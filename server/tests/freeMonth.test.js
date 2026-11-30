// Free-month policy (2026-11-30): scorecard + grant state machine.
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const fm = require('../src/services/freeMonth');

const FIXTURE = 'fm-%@example.com';
const DAY = 86400 * 1000;

// 'YYYY-MM-DD' n days from an ISO date.
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
// Fixed "now": noon in Edmonton on 2026-12-10.
const NOW = new Date('2026-12-10T18:00:00Z');
const TODAY = '2026-12-10';

async function makeUser(tag, { subs = [{ classCode: 'second', status: 'active' }] } = {}) {
  const email = `fm-${tag}@example.com`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1, 'Pat', 'Month') RETURNING id, email`,
    [email]);
  for (const s of subs) {
    await pool.query(
      `INSERT INTO subscriptions (user_id, class_code, status, active_paper, activated_at, stripe_subscription_id, cancel_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [u.id, s.classCode, s.status, s.paper || null, s.activatedAt || '2026-06-01T18:00:00Z',
        s.stripeId || null, s.cancelAt || null]);
  }
  return u;
}

async function activeDays(userId, examIso, n, { table = 'login' } = {}) {
  for (let i = 1; i <= n; i++) {
    const at = `${addDays(examIso, -i)}T18:00:00Z`;
    if (table === 'login') {
      await pool.query(`INSERT INTO login_events (user_id, logged_in_at) VALUES ($1, $2)`, [userId, at]);
    } else {
      await pool.query(
        `INSERT INTO usage_events (user_id, event_type, occurred_at) VALUES ($1, 'feature_use', $2)`, [userId, at]);
    }
  }
}

async function paperDay(email, paper, isoDate) {
  await pool.query(
    `INSERT INTO assessment_attempts (user_email, course_id, kind, started_at, finished_at)
     VALUES ($1, $2, 'practice_exam', $3, $3)`, [email, paper, `${isoDate}T18:00:00Z`]);
}

async function grantRow(userId, fields) {
  const cols = Object.keys(fields);
  const { rows: [g] } = await pool.query(
    `INSERT INTO free_month_grants (user_id, ${cols.join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
    [userId, ...cols.map(c => fields[c])]);
  return g;
}

async function goal(userId, { paper = '2B1', target = addDays(TODAY, 20), exact = true } = {}) {
  await pool.query(
    `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
     VALUES ($1, 'accepted', $2, $3, $4, now())`, [userId, paper, target, exact]);
}

const banked = (userId, extra = {}) => grantRow(userId, {
  class_code: 'second', paper: '2B1', status: 'banked',
  approved_at: '2026-11-01T18:00:00Z', expires_at: '2027-11-01T18:00:00Z', ...extra,
});

const noStripe = jest.fn(async () => { throw new Error('getPeriodEnd should not be called'); });

async function cleanup() {
  await pool.query(`DELETE FROM learner_sessions WHERE learner_id LIKE $1`, [FIXTURE]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
}

beforeAll(cleanup);
afterEach(cleanup);
afterAll(async () => { await pool.end(); });

describe('RULES', () => {
  test('constants', () => {
    expect(fm.RULES).toEqual({
      MIN_ACTIVE_DAYS: 12, WINDOW_DAYS: 60, MIN_PAPER_DAYS: 1, EXPIRY_MONTHS: 12, ACTIVATE_MAX_DAYS: 45, GRACE_DAYS: 30,
    });
  });
});

describe('computeScorecard', () => {
  const EXAM = '2026-11-20';

  test('scorecard meets with 12 active days and one paper day', async () => {
    const u = await makeUser('sc1');
    await activeDays(u.id, EXAM, 12);
    await paperDay(u.email, '2B1', addDays(EXAM, -3));
    const sc = await fm.computeScorecard(pool, u.id, '2B1', EXAM);
    expect(sc.activeDays60).toBe(12);
    expect(sc.paperDays).toBe(1);
    expect(sc.practiceExams).toBe(1);
    expect(sc.verdict).toBe('meets');
    expect(sc.activeWeeks8).toBe(2);
    expect(sc.tenureDays).toBeGreaterThan(100);
  });

  test('11 active days is low_use', async () => {
    const u = await makeUser('sc2');
    await activeDays(u.id, EXAM, 11, { table: 'usage' });
    await paperDay(u.email, '2B1', addDays(EXAM, -3));
    const sc = await fm.computeScorecard(pool, u.id, '2B1', EXAM);
    expect(sc.activeDays60).toBe(11);
    expect(sc.verdict).toBe('low_use');
  });

  test('20 active days but zero paper days is low_use', async () => {
    const u = await makeUser('sc3');
    await activeDays(u.id, EXAM, 20);
    await paperDay(u.email, '2A1', addDays(EXAM, -3)); // other paper does not count
    const sc = await fm.computeScorecard(pool, u.id, '2B1', EXAM);
    expect(sc.activeDays60).toBe(20);
    expect(sc.paperDays).toBe(0);
    expect(sc.verdict).toBe('low_use');
  });

  test('lesson sessions on the paper count as paper days; activity outside the window does not', async () => {
    const u = await makeUser('sc4');
    await pool.query(
      `INSERT INTO learner_sessions (learner_id, lesson_code, created_at, updated_at) VALUES ($1, '2B1-3-2', $2, $2)`,
      [u.email, `${addDays(EXAM, -5)}T18:00:00Z`]);
    await pool.query(
      `INSERT INTO learner_sessions (learner_id, lesson_code, created_at, updated_at) VALUES ($1, '2B12-1-1', $2, $2)`,
      [u.email, `${addDays(EXAM, -6)}T18:00:00Z`]);
    await pool.query(`INSERT INTO login_events (user_id, logged_in_at) VALUES ($1, $2)`,
      [u.id, `${addDays(EXAM, -61)}T18:00:00Z`]);
    await goal(u.id, { paper: '2B1', target: EXAM });
    await pool.query(`UPDATE coaching_profiles SET text_opt_in_at = now() WHERE user_id = $1`, [u.id]);
    const sc = await fm.computeScorecard(pool, u.id, '2B1', EXAM);
    expect(sc.paperDays).toBe(1);
    expect(sc.activeDays60).toBe(0);
    expect(sc.coaching.goalPaper).toBe('2B1');
    expect(sc.coaching.goalSetAt).toBeTruthy();
    expect(sc.coaching.textOptIn).toBe(true);
  });
});

describe('isGrace', () => {
  const sub = { activated_at: new Date('2026-10-01T18:00:00Z') };
  test('pre-effective sub, exam within 30 days of effective', () => {
    expect(fm.isGrace(sub, '2026-12-31', '2026-12-05')).toBe(true);
    expect(fm.isGrace(sub, '2027-01-04', '2026-12-05')).toBe(true);
    expect(fm.isGrace(sub, '2027-01-05', '2026-12-05')).toBe(false);
  });
  test('sub activated on or after effective is not grace', () => {
    expect(fm.isGrace({ activated_at: new Date('2026-12-05T18:00:00Z') }, '2026-12-20', '2026-12-05')).toBe(false);
  });
  test('unset effective is never grace', () => {
    expect(fm.isGrace(sub, '2026-12-20', '')).toBe(false);
    expect(fm.isGrace(sub, '2026-12-20', undefined)).toBe(false);
  });
});

describe('createClaim', () => {
  test('createClaim 404 for unknown email', async () => {
    const r = await fm.createClaim(pool, { email: 'fm-nobody@example.com', paper: '2B1', examWrittenOn: '2026-11-20' });
    expect(r.status).toBe(404);
  });

  test('createClaim 409 already_used for legacy row', async () => {
    const u = await makeUser('legacy');
    await grantRow(u.id, { class_code: 'second', paper: '2A3', status: 'used', legacy: true });
    const r = await fm.createClaim(pool, { email: u.email, paper: '2B1', examWrittenOn: '2026-11-20' });
    expect(r.status).toBe(409);
    expect(r.reason).toBe('already_used');
    expect(r.grant.paper).toBe('2A3');
  });

  test('createClaim 422 for fourth_a-only user', async () => {
    const u = await makeUser('fourth', { subs: [{ classCode: 'fourth_a', status: 'active' }] });
    const r = await fm.createClaim(pool, { email: u.email, paper: '4A', examWrittenOn: '2026-11-20' });
    expect(r.status).toBe(422);
  });

  test('createClaim 422 for a paper outside the class', async () => {
    const u = await makeUser('wrongpaper', { subs: [{ classCode: 'third', status: 'active' }] });
    const r = await fm.createClaim(pool, { email: u.email, paper: '2B1', examWrittenOn: '2026-11-20' });
    expect(r.status).toBe(422);
  });

  test('createClaim 201 stores an under_review grant with a scorecard snapshot; email is case-insensitive', async () => {
    const u = await makeUser('ok', { subs: [{ classCode: 'second', status: 'inactive' }] });
    const r = await fm.createClaim(pool, {
      email: u.email.toUpperCase(), paper: '2b1', examWrittenOn: '2026-11-20', evidenceRef: 'gmail:abc',
    });
    expect(r.status).toBe(201);
    expect(r.grant).toMatchObject({ status: 'under_review', paper: '2B1', class_code: 'second', evidence_ref: 'gmail:abc' });
    expect(r.grant.scorecard.verdict).toBe('low_use');
    const again = await fm.createClaim(pool, { email: u.email, paper: '2B1', examWrittenOn: '2026-11-20' });
    expect(again.status).toBe(409);
    expect(again.reason).toBe('already_claimed');
  });

  test('createClaim with no paper uses the current 2nd/3rd Class paper; no date uses today, flagged', async () => {
    const u = await makeUser('nopaper', { subs: [
      { classCode: 'second', status: 'inactive', paper: '2A1', activatedAt: '2026-01-01T18:00:00Z' },
      { classCode: 'second', status: 'active', paper: '2B2', activatedAt: '2026-03-01T18:00:00Z' },
      { classCode: 'second', status: 'inactive', paper: '2A3', activatedAt: '2026-05-01T18:00:00Z' },
    ] });
    const now = new Date('2026-12-01T03:00:00Z'); // still Nov 30 in Edmonton
    const r = await fm.createClaim(pool, { email: u.email, paper: null, examWrittenOn: null }, now);
    expect(r.status).toBe(201);
    expect(r.grant.paper).toBe('2B2');
    const { rows: [d] } = await pool.query(
      `SELECT to_char(exam_written_on, 'YYYY-MM-DD') AS d FROM free_month_grants WHERE id = $1`, [r.grant.id]);
    expect(d.d).toBe('2026-11-30');
    expect(r.grant.scorecard).toMatchObject({ date_unknown: true, paper_assumed: true });
  });

  test('createClaim with a paper and date given sets neither flag', async () => {
    const u = await makeUser('flags', { subs: [{ classCode: 'second', status: 'active', paper: '2B2' }] });
    const r = await fm.createClaim(pool, { email: u.email, paper: '2B1', examWrittenOn: '2026-11-20' });
    expect(r.status).toBe(201);
    expect(r.grant.scorecard.date_unknown).toBeUndefined();
    expect(r.grant.scorecard.paper_assumed).toBeUndefined();
  });

  test('createClaim with no paper and none on file is 422 no_paper', async () => {
    const u = await makeUser('nopaper2', { subs: [{ classCode: 'second', status: 'active' }] });
    const r = await fm.createClaim(pool, { email: u.email, examWrittenOn: '2026-11-20' });
    expect(r).toEqual({ status: 422, reason: 'no_paper' });
    // A 4th Class paper on file is not a 2nd/3rd Class paper.
    const v = await makeUser('nopaper4', { subs: [{ classCode: 'fourth_a', status: 'active', paper: '4A' }] });
    expect((await fm.createClaim(pool, { email: v.email })).reason).toBe('not_eligible');
  });

  test('createClaim still rejects a malformed date', async () => {
    const u = await makeUser('baddate', { subs: [{ classCode: 'second', status: 'active', paper: '2B1' }] });
    expect(await fm.createClaim(pool, { email: u.email, paper: '2B1', examWrittenOn: 'Nov 20' }))
      .toEqual({ status: 422, reason: 'bad_date' });
  });
});

describe('decide', () => {
  const review = (userId, verdict, extra = {}) => grantRow(userId, {
    class_code: 'second', paper: '2B1', status: 'under_review', scorecard: { verdict }, ...extra,
  });

  test('approve sets expires_at 12 months out', async () => {
    const u = await makeUser('ap1');
    const g = await review(u.id, 'meets');
    const out = await fm.decide(pool, g.id, 'approve', null, new Date('2026-12-01T18:00:00Z'));
    expect(out.status).toBe('banked');
    expect(out.decision).toBe('approve');
    expect(out.override).toBe(false);
    expect(out.approved_at.toISOString()).toBe('2026-12-01T18:00:00.000Z');
    expect(out.expires_at.toISOString()).toBe('2027-12-01T18:00:00.000Z');
  });

  test('approve on low_use sets override and stores the reason', async () => {
    const u = await makeUser('ap2');
    const g = await review(u.id, 'low_use');
    const out = await fm.decide(pool, g.id, 'approve', 'a_effort');
    expect(out.status).toBe('banked');
    expect(out.override).toBe(true);
    expect(out.decision_reason).toBe('a_effort');
  });

  test('approve_now refused unless grace', async () => {
    const u = await makeUser('ap3');
    const g = await review(u.id, 'meets');
    await expect(fm.decide(pool, g.id, 'approve_now')).rejects.toMatchObject({ code: 'not_grace' });
    const { rows: [still] } = await pool.query(`SELECT status FROM free_month_grants WHERE id = $1`, [g.id]);
    expect(still.status).toBe('under_review');

    const u2 = await makeUser('ap3g');
    const g2 = await review(u2.id, 'low_use', { grace: true });
    const out = await fm.decide(pool, g2.id, 'approve_now', 'a_other');
    expect(out.status).toBe('activation_requested');
    expect(out.decision).toBe('approve_now');
    expect(out.activation_requested_at).toBeTruthy();
  });

  test('decline stores the reason', async () => {
    const u = await makeUser('dc');
    const g = await review(u.id, 'low_use');
    const out = await fm.decide(pool, g.id, 'decline', 'd_little_use');
    expect(out).toMatchObject({ status: 'declined', decision: 'decline', decision_reason: 'd_little_use' });
  });

  test('decide twice is a no-op', async () => {
    const u = await makeUser('twice');
    const g = await review(u.id, 'meets');
    const first = await fm.decide(pool, g.id, 'approve', null);
    const second = await fm.decide(pool, g.id, 'decline', 'd_other');
    expect(second.status).toBe('banked');
    expect(second.decision).toBe('approve');
    expect(second.updated_at.getTime()).toBe(first.updated_at.getTime());
  });
});

describe('requestActivation', () => {
  test('none when there is no banked grant', async () => {
    const u = await makeUser('none');
    expect(await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).toEqual({ ok: false, code: 'none' });
  });

  test('not_opted_in without a goal', async () => {
    const u = await makeUser('noopt');
    await banked(u.id);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('not_opted_in');
  });

  test('activation requires goal on grant paper', async () => {
    const u = await makeUser('mismatch');
    await banked(u.id);
    await goal(u.id, { paper: '2A1' });
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('paper_mismatch');
  });

  test('no_exact_date', async () => {
    const u = await makeUser('noexact');
    await banked(u.id);
    await goal(u.id, { exact: false });
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('no_exact_date');
  });

  test('too_far at 46 days, ok at 45', async () => {
    const u = await makeUser('far');
    await banked(u.id);
    await goal(u.id, { target: addDays(TODAY, 46) });
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('too_far');
    await pool.query(`UPDATE coaching_profiles SET target_date = $2 WHERE user_id = $1`, [u.id, addDays(TODAY, 45)]);
    const ok = await fm.requestActivation(pool, u, NOW, { getPeriodEnd: async () => null });
    expect(ok.ok).toBe(true);
    expect(ok.grant.status).toBe('activation_requested');
    expect(ok.grant.exam_date).toBeTruthy();
    expect(ok.grant.activation_requested_at.toISOString()).toBe(NOW.toISOString());
  });

  test('activation refuses past or same-day exam', async () => {
    const u = await makeUser('past');
    await banked(u.id);
    await goal(u.id, { target: TODAY });
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('past');
    await pool.query(`UPDATE coaching_profiles SET target_date = $2 WHERE user_id = $1`, [u.id, addDays(TODAY, -1)]);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('past');
  });

  test('covered when renewing sub current period end >= exam_date', async () => {
    const u = await makeUser('covered', { subs: [{ classCode: 'second', status: 'active', stripeId: 'sub_fm_cov' }] });
    await banked(u.id);
    await goal(u.id, { target: addDays(TODAY, 20) });
    const getPeriodEnd = jest.fn(async () => new Date(`${addDays(TODAY, 20)}T20:00:00Z`));
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd })).code).toBe('covered');
    expect(getPeriodEnd).toHaveBeenCalledWith('sub_fm_cov');
    const g = await pool.query(`SELECT status FROM free_month_grants WHERE user_id = $1`, [u.id]);
    expect(g.rows[0].status).toBe('banked');

    // Period ends the day before the exam: not covered.
    const earlier = jest.fn(async () => new Date(`${addDays(TODAY, 19)}T20:00:00Z`));
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: earlier })).ok).toBe(true);
  });

  test('a sub with cancel_at is not covered (no Stripe lookup)', async () => {
    const u = await makeUser('cancelat', {
      subs: [{ classCode: 'second', status: 'active', stripeId: 'sub_fm_c', cancelAt: '2027-03-01T00:00:00Z' }],
    });
    await banked(u.id);
    await goal(u.id);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).ok).toBe(true);
  });

  test('activation refused after class change', async () => {
    const u = await makeUser('classchg', { subs: [
      { classCode: 'second', status: 'inactive' },
      { classCode: 'third', status: 'active', stripeId: 'sub_fm_3' },
    ] });
    await banked(u.id);
    await goal(u.id);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('class_changed');
  });

  test('ended subscription can still activate', async () => {
    const u = await makeUser('ended', { subs: [{ classCode: 'second', status: 'inactive', stripeId: 'sub_fm_e' }] });
    await banked(u.id);
    await goal(u.id);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).ok).toBe(true);
  });

  test('expired after expires_at', async () => {
    const u = await makeUser('exp');
    await banked(u.id, { expires_at: '2026-12-09T18:00:00Z' });
    await goal(u.id);
    expect((await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe })).code).toBe('expired');
  });

  test('a second request on an activation_requested grant is ok and unchanged', async () => {
    const u = await makeUser('again');
    const g = await banked(u.id, { status: 'activation_requested', activation_requested_at: '2026-12-09T18:00:00Z' });
    const r = await fm.requestActivation(pool, u, NOW, { getPeriodEnd: noStripe });
    expect(r.ok).toBe(true);
    expect(r.grant.activation_requested_at.toISOString()).toBe(new Date(g.activation_requested_at).toISOString());
  });
});

describe('forfeit, markApplied, sweep', () => {
  test('forfeit a banked grant; leaves a used one alone', async () => {
    const u = await makeUser('forf');
    await banked(u.id);
    const out = await fm.forfeit(pool, u.id, 'passed');
    expect(out.status).toBe('forfeited');
    const u2 = await makeUser('forf2');
    await grantRow(u2.id, { class_code: 'second', paper: '2B1', status: 'used' });
    expect(await fm.forfeit(pool, u2.id, 'other_paper')).toBeNull();
    await expect(fm.forfeit(pool, u.id, 'bogus')).rejects.toThrow();
  });

  test('markApplied moves activation_requested to active once', async () => {
    const u = await makeUser('applied');
    const g = await banked(u.id, { status: 'activation_requested' });
    const out = await fm.markApplied(pool, g.id, {
      method: 'renewal_coupon', refs: { coupon: 'c_1', subscription: 'sub_1' },
      periodStart: new Date('2026-12-15T00:00:00Z'), periodEnd: new Date('2027-01-15T00:00:00Z'),
    });
    expect(out).toMatchObject({ status: 'active', stripe_method: 'renewal_coupon' });
    expect(out.stripe_refs).toEqual({ coupon: 'c_1', subscription: 'sub_1' });
    expect(out.applied_at).toBeTruthy();
    const again = await fm.markApplied(pool, g.id, { method: 'extend_cancel_at', refs: {}, periodStart: null, periodEnd: null });
    expect(again.stripe_method).toBe('renewal_coupon');
  });

  test('sweep expires banked and closes active', async () => {
    const a = await makeUser('sw1');
    const b = await makeUser('sw2');
    const c = await makeUser('sw3');
    const d = await makeUser('sw4');
    const ga = await banked(a.id, { expires_at: '2026-12-01T00:00:00Z' });
    const gb = await grantRow(b.id, { class_code: 'second', paper: '2B1', status: 'active', period_end: '2026-12-05T00:00:00Z' });
    const gc = await banked(c.id); // not expired
    const gd = await grantRow(d.id, { class_code: 'second', paper: '2B1', status: 'active', period_end: '2027-01-05T00:00:00Z' });
    const r = await fm.sweep(pool, NOW);
    expect(r.expired).toBeGreaterThanOrEqual(1);
    expect(r.used).toBeGreaterThanOrEqual(1);
    const st = async id => (await pool.query(`SELECT status FROM free_month_grants WHERE id = $1`, [id])).rows[0].status;
    expect(await st(ga.id)).toBe('expired');
    expect(await st(gb.id)).toBe('used');
    expect(await st(gc.id)).toBe('banked');
    expect(await st(gd.id)).toBe('active');
  });
});
