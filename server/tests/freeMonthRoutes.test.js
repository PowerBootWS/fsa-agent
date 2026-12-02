// Free-month policy (2026-11-30): routes, Russ's coach-bot cards, student emails.
// coachBot, email and Stripe are mocked: no Telegram, no mail, no network.
jest.mock('../src/services/coachBot', () => ({ notify: jest.fn().mockResolvedValue(555), edit: jest.fn().mockResolvedValue(true) }));
jest.mock('../src/services/email', () => ({
  sendFreeMonthBanked: jest.fn().mockResolvedValue(),
  sendFreeMonthOn: jest.fn().mockResolvedValue(),
}));
jest.mock('fsa-common', () => ({
  ...jest.requireActual('fsa-common'),
  telegram: { notifyOwner: jest.fn().mockResolvedValue(true) },
}));
const mockStripe = {
  coupons: { create: jest.fn() },
  subscriptions: { retrieve: jest.fn(), update: jest.fn(), create: jest.fn() },
};
jest.mock('stripe', () => () => mockStripe);

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const coachBot = require('../src/services/coachBot');
const { telegram } = require('fsa-common');
const email = require('../src/services/email');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const authRouter = require('../src/routes/auth');
const freeMonthRouter = require('../src/routes/freeMonth');
const { addDays, localDate } = require('../src/services/freeMonth');

const FIXTURE = 'fmr-%@example.com';
const PASSWORD = 'longenoughpassword';
const TOKEN = 'test-claim-token';
const SECRET = 'test-internal';
const TODAY = localDate(new Date());
const ts = iso => Math.floor(Date.parse(iso) / 1000);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRouter);
  app.use('/api/platform', freeMonthRouter);
  return app;
}

async function student(app, tag, { stripeId = null, activatedAt = '2026-06-01T18:00:00Z' } = {}) {
  const em = `fmr-${tag}@example.com`;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, password_hash) VALUES ($1, 'Pat', 'Month', $2) RETURNING id`,
    [em, hash]);
  await pool.query(
    `INSERT INTO subscriptions (user_id, class_code, status, active_paper, activated_at, stripe_subscription_id)
     VALUES ($1, 'second', 'active', '2B1', $2, $3)`, [u.id, activatedAt, stripeId]);
  const res = await request(app).post('/api/auth/login').send({ email: em, password: PASSWORD });
  const cookie = (res.headers['set-cookie'] || []).find(c => c.startsWith('fsa_session=')).split(';')[0];
  return { id: u.id, email: em, cookie };
}

async function grant(userId, { status = 'under_review', verdict = 'meets', grace = false, extra = '' } = {}) {
  const { rows: [g] } = await pool.query(
    `INSERT INTO free_month_grants (user_id, class_code, paper, status, grace, exam_written_on, scorecard, bot_message_id
       ${extra ? ', approved_at, expires_at' : ''})
     VALUES ($1, 'second', '2B1', $2, $3, '2026-11-20', $4, 777 ${extra ? ", now(), now() + interval '12 months'" : ''})
     RETURNING *`,
    [userId, status, grace, { activeDays60: 20, activeWeeks8: 6, paperDays: 9, practiceExams: 3,
      coaching: { goalSetAt: null, goalPaper: null, textOptIn: false }, verdict }]);
  return g;
}

const grantNow = async id => (await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [id])).rows[0];
const lastEdit = () => coachBot.edit.mock.calls[coachBot.edit.mock.calls.length - 1];
const btnData = buttons => buttons.flat().map(b => b.data);

afterAll(async () => { await pool.end(); });

describe('free month routes', () => {
  let app;
  beforeAll(async () => { await deleteFixtureUsersByEmailLike(pool, FIXTURE); });
  beforeEach(() => {
    app = buildApp();
    process.env.FREE_MONTH_CLAIM_TOKEN = TOKEN;
    process.env.INTERNAL_SECRET = SECRET;
    delete process.env.FREE_MONTH_POLICY_EFFECTIVE;
    jest.clearAllMocks();
    coachBot.notify.mockResolvedValue(555);
  });
  afterEach(async () => {
    await pool.query(`DELETE FROM coaching_profiles WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
    await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  });

  const claim = (body, token = TOKEN) => {
    const r = request(app).post('/api/platform/free-month/internal/claim');
    if (token) r.set('x-free-month-token', token);
    return r.send(body);
  };
  const decide = (action, id, secret = SECRET) =>
    request(app).post('/api/platform/free-month/internal/decide').set('x-internal-secret', secret).send({ action, id });

  it('claim requires token', async () => {
    const body = { email: 'fmr-nobody@example.com', paper: '2B1', exam_written_on: '2026-11-20' };
    expect((await claim(body, null)).status).toBe(401);
    expect((await claim(body, 'wrong')).status).toBe(401);
    expect(coachBot.notify).not.toHaveBeenCalled();
  });

  it('claim 404 unknown email', async () => {
    const res = await claim({ email: 'fmr-nobody@example.com', paper: '2B1', exam_written_on: '2026-11-20' });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ reason: 'no_user' });
    expect(coachBot.notify).not.toHaveBeenCalled();
  });

  it('claim notifies coach bot with buttons', async () => {
    const s = await student(app, 'claim');
    const res = await claim({ email: s.email, paper: '2b1', exam_written_on: '2026-11-20', evidence_ref: 'gmail:abc' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'under_review', verdict: 'low_use', grace: false, carded: true });
    const [text, opts] = coachBot.notify.mock.calls[0];
    expect(text).toBe("Pat Month (2B1) didn't pass, wrote Nov 20. Active 0 of 60 days, 0/8 weeks, 2B1 on 0 days, "
      + '0 practice exams. Coaching: none, texts no. Verdict: low use.');
    expect(btnData(opts.buttons)).toEqual([`fm:approve:${res.body.id}`, `fm:decline:${res.body.id}`]);
    expect(Number((await grantNow(res.body.id)).bot_message_id)).toBe(555);
    // A second claim for the same student is a 409, no second card.
    const again = await claim({ email: s.email, paper: '2B1', exam_written_on: '2026-11-20' });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ id: res.body.id, status: 'under_review', carded: true });
    expect(coachBot.notify).toHaveBeenCalledTimes(1);
    expect((await grantNow(res.body.id)).reminders.claim_card_at).toBeTruthy();
  });

  it('claim with null paper and date uses their current paper and today, flagged on the card', async () => {
    const s = await student(app, 'nulls');
    const res = await claim({ email: s.email, paper: null, exam_written_on: null });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'under_review', paper: '2B1', dateUnknown: true, carded: true });
    const [text] = coachBot.notify.mock.calls[0];
    expect(text).toMatch(/^Pat Month \(2B1, paper not given so their current one\) didn't pass, exam date not given\. /);
    const g = await grantNow(res.body.id);
    expect(g.scorecard).toMatchObject({ date_unknown: true, paper_assumed: true });
  });

  it('claim with the fields missing entirely works too; no paper on file is 422 no_paper', async () => {
    const s = await student(app, 'missing');
    expect((await claim({ email: s.email })).status).toBe(201);
    const t = await student(app, 'nopaper');
    await pool.query(`UPDATE subscriptions SET active_paper = NULL WHERE user_id = $1`, [t.id]);
    const res = await claim({ email: t.email, exam_written_on: '2026-11-20' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ reason: 'no_paper' });
    // Wrong types are still a 400.
    expect((await claim({ email: t.email, paper: 7 })).status).toBe(400);
    expect((await claim({ paper: '2B1' })).status).toBe(400);
  });

  it('claim card that failed to send is resent on the pipeline retry', async () => {
    const s = await student(app, 'cardfail');
    const body = { email: s.email, paper: '2B1', exam_written_on: '2026-11-20' };
    coachBot.notify.mockRejectedValueOnce(new Error('Telegram sendMessage 502'));
    const first = await claim(body);
    expect(first.status).toBe(201);
    expect(first.body.carded).toBe(false);
    expect(telegram.notifyOwner).toHaveBeenCalledTimes(1);
    expect(telegram.notifyOwner.mock.calls[0][0]).toMatch(/didn't send/);
    let g = await grantNow(first.body.id);
    expect(g.bot_message_id).toBeNull();
    expect(g.reminders.claim_card_at).toBeUndefined();

    // Env unset: notify returns false, still not delivered.
    coachBot.notify.mockResolvedValueOnce(false);
    expect((await claim(body)).body.carded).toBe(false);

    const retry = await claim(body);
    expect(retry.status).toBe(409);
    expect(retry.body).toMatchObject({ id: first.body.id, status: 'under_review', carded: true });
    g = await grantNow(first.body.id);
    expect(Number(g.bot_message_id)).toBe(555);
    expect(g.reminders.claim_card_at).toBeTruthy();
    expect(coachBot.notify).toHaveBeenCalledTimes(3);
    expect((await claim(body)).body.carded).toBe(true);
    expect(coachBot.notify).toHaveBeenCalledTimes(3);
  });

  it('grace claim card offers Approve + apply now', async () => {
    process.env.FREE_MONTH_POLICY_EFFECTIVE = '2026-12-01';
    const s = await student(app, 'grace');
    await pool.query(
      `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
       VALUES ($1, 'accepted', '2B1', '2027-01-14', true, now())`, [s.id]);
    const res = await claim({ email: s.email, paper: '2B1', exam_written_on: '2026-11-20' });
    expect(res.body.grace).toBe(true);
    const [text, opts] = coachBot.notify.mock.calls[0];
    expect(text).toMatch(/Coaching: 2B1 Jan 14, texts no\. Verdict: low use, grace\.$/);
    expect(btnData(opts.buttons)).toContain(`fm:approve_now:${res.body.id}`);
  });

  it('decide approve on meets banks and emails', async () => {
    const s = await student(app, 'meets');
    const g = await grant(s.id);
    expect((await decide('approve', g.id, 'wrong')).status).toBe(401);
    const res = await decide('approve', g.id);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const after = await grantNow(g.id);
    expect(after.status).toBe('banked');
    expect(after.decision_reason).toBeNull();
    expect(email.sendFreeMonthBanked).toHaveBeenCalledTimes(1);
    const [u, paper, expiresAt] = email.sendFreeMonthBanked.mock.calls[0];
    expect(u).toMatchObject({ email: s.email, first_name: 'Pat' });
    expect(paper).toBe('2B1');
    expect(new Date(expiresAt).getTime()).toBe(new Date(after.expires_at).getTime());
    const [msgId, text, opts] = lastEdit();
    expect(Number(msgId)).toBe(777);
    expect(text).toMatch(/\n\n✓ Approved, banked until [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/);
    expect(opts.buttons).toBeUndefined();
    // Telegram retry: no second email.
    const again = await decide('approve', g.id);
    expect(again.status).toBe(200);
    expect(email.sendFreeMonthBanked).toHaveBeenCalledTimes(1);
  });

  it('decide approve on low_use asks for reason first', async () => {
    const s = await student(app, 'lowuse');
    const g = await grant(s.id, { verdict: 'low_use' });
    const res = await decide('approve', g.id);
    expect(res.body.ok).toBe(true);
    expect((await grantNow(g.id)).status).toBe('under_review');
    expect(btnData(lastEdit()[2].buttons)).toEqual([`fm:a_effort:${g.id}`, `fm:a_other:${g.id}`]);
    expect(email.sendFreeMonthBanked).not.toHaveBeenCalled();

    await decide('a_effort', g.id).expect(200);
    const after = await grantNow(g.id);
    expect(after).toMatchObject({ status: 'banked', decision_reason: 'Effort shown elsewhere', override: true });
    expect(email.sendFreeMonthBanked).toHaveBeenCalledTimes(1);
  });

  it('decline asks for a reason, then declines without emailing the student', async () => {
    const s = await student(app, 'decline');
    const g = await grant(s.id);
    await decide('decline', g.id).expect(200);
    expect((await grantNow(g.id)).status).toBe('under_review');
    expect(btnData(lastEdit()[2].buttons)).toEqual([`fm:d_little_use:${g.id}`, `fm:d_no_result:${g.id}`, `fm:d_other:${g.id}`]);
    await decide('d_no_result', g.id).expect(200);
    expect(await grantNow(g.id)).toMatchObject({ status: 'declined', decision_reason: 'No result shown' });
    expect(lastEdit()[1]).toMatch(/✓ Declined \(No result shown\)\. Reply to them from the held support draft\.$/);
    expect(email.sendFreeMonthBanked).not.toHaveBeenCalled();
    expect(email.sendFreeMonthOn).not.toHaveBeenCalled();
  });

  it('decide rejects unknown actions and approve_now outside grace', async () => {
    const s = await student(app, 'badaction');
    const g = await grant(s.id);
    expect((await decide('r_other', g.id)).status).toBe(400);
    const res = await decide('approve_now', g.id);
    expect(res.body).toEqual({ ok: false, text: 'Not in the grace window.' });
    expect((await grantNow(g.id)).status).toBe('under_review');
  });

  it('apply tap runs applyGrant once', async () => {
    const s = await student(app, 'apply', { stripeId: 'sub_fmr_apply' });
    const g = await grant(s.id, { status: 'activation_requested', extra: 'approved' });
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_fmr_apply', customer: 'cus_x', status: 'active', cancel_at: null, cancel_at_period_end: false,
      billing_cycle_anchor: ts('2026-08-24T23:34:00Z'),
      items: { data: [{ current_period_start: ts('2026-10-24T23:34:00Z'), current_period_end: ts('2026-11-24T23:34:00Z'),
        price: { id: 'price_x', product: 'prod_x', recurring: { interval: 'month', interval_count: 1 } } }] },
    });
    mockStripe.coupons.create.mockResolvedValue({ id: 'coup_fmr' });
    mockStripe.subscriptions.update.mockResolvedValue({});
    await pool.query(`UPDATE free_month_grants SET exam_date = '2026-12-20' WHERE id = $1`, [g.id]);

    const [a, b] = await Promise.all([decide('apply', g.id), decide('apply', g.id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await decide('apply', g.id);
    expect(c.body.ok).toBe(true);

    expect(mockStripe.coupons.create).toHaveBeenCalledTimes(1);
    expect(mockStripe.subscriptions.update).toHaveBeenCalledTimes(1);
    expect((await grantNow(g.id)).status).toBe('active');
    expect(email.sendFreeMonthOn).toHaveBeenCalledTimes(1);
    expect(email.sendFreeMonthOn.mock.calls[0][1]).toBe('2B1');
    expect(email.sendFreeMonthOn.mock.calls[0][4]).toBe('renewal_coupon');
    expect(coachBot.edit).toHaveBeenCalledWith(777, expect.stringMatching(/✓ Done\. Next renewal/), expect.anything());
  });

  it('activate notifies Russ with Apply', async () => {
    const s = await student(app, 'activate');
    const g = await grant(s.id, { status: 'banked', extra: 'approved' });
    await pool.query(
      `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
       VALUES ($1, 'accepted', '2B1', $2, true, now())`, [s.id, addDays(TODAY, 20)]);
    const res = await request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'activation_requested' });
    const [text, opts] = coachBot.notify.mock.calls[0];
    expect(text).toMatch(/^Pat Month activated, 2B1, exam [A-Z][a-z]{2} \d{1,2}\. Apply\?$/);
    expect(btnData(opts.buttons)).toEqual([`fm:apply:${g.id}`]);
    expect(Number((await grantNow(g.id)).bot_message_id)).toBe(555);
    // A second tap is fine and doesn't send a second card.
    await request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie).expect(200);
    expect(coachBot.notify).toHaveBeenCalledTimes(1);
  });

  it('activation card that failed to send is resent on the next Activate tap, once', async () => {
    const s = await student(app, 'actfail');
    const g = await grant(s.id, { status: 'banked', extra: 'approved' });
    await pool.query(
      `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
       VALUES ($1, 'accepted', '2B1', $2, true, now())`, [s.id, addDays(TODAY, 20)]);
    const tap = () => request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie);
    coachBot.notify.mockRejectedValueOnce(new Error('Telegram sendMessage 502'));
    expect((await tap()).body).toEqual({ status: 'activation_requested' });
    expect(telegram.notifyOwner).toHaveBeenCalledTimes(1);
    expect((await grantNow(g.id)).reminders.activation_card_at).toBeUndefined();

    await tap().expect(200);
    await tap().expect(200);
    expect(coachBot.notify).toHaveBeenCalledTimes(2);
    const [text, opts] = coachBot.notify.mock.calls[1];
    expect(text).toMatch(/^Pat Month activated, 2B1/);
    expect(btnData(opts.buttons)).toEqual([`fm:apply:${g.id}`]);
    const after = await grantNow(g.id);
    expect(after.reminders.activation_card_at).toBeTruthy();
    expect(Number(after.bot_message_id)).toBe(555);
  });

  it('activate returns 409 covered', async () => {
    const s = await student(app, 'covered', { stripeId: 'sub_fmr_cov' });
    await grant(s.id, { status: 'banked', extra: 'approved' });
    await pool.query(
      `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
       VALUES ($1, 'accepted', '2B1', $2, true, now())`, [s.id, addDays(TODAY, 20)]);
    const end = Math.floor((Date.now() + 30 * 86400000) / 1000);
    mockStripe.subscriptions.retrieve.mockResolvedValue({ id: 'sub_fmr_cov', items: { data: [{ current_period_end: end }] } });
    const res = await request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ code: 'covered' });
    expect(coachBot.notify).not.toHaveBeenCalled();

    mockStripe.subscriptions.retrieve.mockRejectedValue(new Error('stripe down'));
    const down = await request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie);
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ code: 'try_later' });
  });

  it('covered refusal at Apply re-banks, and the next Activate sends Russ a fresh card', async () => {
    const s = await student(app, 'recover', { stripeId: 'sub_fmr_recover' });
    const g = await grant(s.id, { status: 'banked', extra: 'approved' });
    await pool.query(
      `INSERT INTO coaching_profiles (user_id, invite_status, paper, target_date, date_is_exact, goal_set_at)
       VALUES ($1, 'accepted', '2B1', $2, true, now())`, [s.id, addDays(TODAY, 20)]);
    const now = Math.floor(Date.now() / 1000);
    const liveSub = periodEnd => ({
      id: 'sub_fmr_recover', customer: 'cus_x', status: 'active', cancel_at: null, cancel_at_period_end: false,
      billing_cycle_anchor: now - 25 * 86400,
      items: { data: [{ current_period_start: now - 25 * 86400, current_period_end: periodEnd,
        price: { id: 'price_x', product: 'prod_x', recurring: { interval: 'month', interval_count: 1 } } }] },
    });
    const tap = () => request(app).post('/api/platform/free-month/activate').set('Cookie', s.cookie);

    // Period ends before the exam: activation goes through, card #1.
    mockStripe.subscriptions.retrieve.mockResolvedValue(liveSub(now + 5 * 86400));
    expect((await tap()).body).toEqual({ status: 'activation_requested' });
    expect(coachBot.notify).toHaveBeenCalledTimes(1);

    // By Apply the period runs past the exam (student renewed): covered, back to banked.
    mockStripe.subscriptions.retrieve.mockResolvedValue(liveSub(now + 30 * 86400));
    const r = await decide('apply', g.id);
    expect(r.body.ok).toBe(false);
    expect(r.body.text).toMatch(/^Already covered through the exam/);
    const rebanked = await grantNow(g.id);
    expect(rebanked.status).toBe('banked');
    expect(rebanked.reminders.activation_card_at).toBeUndefined();
    expect(mockStripe.coupons.create).not.toHaveBeenCalled();

    // Later the period is short of the exam again: Activate sends a fresh card.
    mockStripe.subscriptions.retrieve.mockResolvedValue(liveSub(now + 5 * 86400));
    expect((await tap()).body).toEqual({ status: 'activation_requested' });
    expect(coachBot.notify).toHaveBeenCalledTimes(2);
    expect(btnData(coachBot.notify.mock.calls[1][1].buttons)).toEqual([`fm:apply:${g.id}`]);
    expect((await grantNow(g.id)).reminders.activation_card_at).toBeTruthy();
  });

  it("student cannot read another student's grant", async () => {
    const a = await student(app, 'owner');
    const b = await student(app, 'other');
    await grant(a.id, { status: 'banked', extra: 'approved' });
    const mine = await request(app).get('/api/platform/free-month').set('Cookie', a.cookie);
    expect(mine.status).toBe(200);
    expect(mine.body.grant).toMatchObject({ status: 'banked', paper: '2B1', examDate: null, periodEnd: null });
    expect(mine.body.grant.expiresAt).toBeTruthy();
    const theirs = await request(app).get('/api/platform/free-month').set('Cookie', b.cookie);
    expect(theirs.body).toEqual({ grant: null });
    expect((await request(app).get('/api/platform/free-month')).status).toBe(401);
  });
});
