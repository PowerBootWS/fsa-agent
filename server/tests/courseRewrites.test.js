// Plan 3 Task 5: paid (Stripe) and instructor-granted final rewrites.
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
process.env.ADMIN_EMAILS = 'course-rw-admin@example.com';
process.env.INTERNAL_SECRET = 'test-internal-secret';
process.env.STRIPE_PRICE_COURSE_FINAL_REWRITE_ID = 'price_rewrite_test';
jest.mock('axios');
jest.mock('fsa-common', () => ({
  ...jest.requireActual('fsa-common'),
  email: { sendEmail: jest.fn().mockResolvedValue({}) },
  telegram: { notifyOwner: jest.fn().mockResolvedValue(true) },
}));
const mockStripe = {
  customers: { create: jest.fn().mockResolvedValue({ id: 'cus_rw_test' }) },
  checkout: { sessions: { create: jest.fn().mockResolvedValue({ url: 'https://checkout.stripe.test/s' }) } },
};
jest.mock('stripe', () => () => mockStripe);
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { loadProgress } = require('../src/services/course/progress');
const rewrites = require('../src/services/course/rewrites');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-rw-%@example.com';
const cookies = {};
const ids = {};
let E;

async function makeUser(tag) {
  const em = `course-rw-${tag}@example.com`;
  const token = `test-token-${em}`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token) VALUES ($1,'Rae','Writer',$2) RETURNING id`,
    [em, token]);
  cookies[tag] = `fsa_session=${token}`;
  ids[tag] = u.id;
  return u.id;
}

const cleanEnrollments = () => pool.query(
  `DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);

async function setFinal(daysAgo) {
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1 AND kind = 'final'`, [E.id]);
  if (daysAgo == null) return;
  await pool.query(
    `INSERT INTO course_attempts (enrollment_id, kind, attempt_no, started_at, submitted_at, score_pct)
     VALUES ($1,'final',1, now() - make_interval(days => $2), now() - make_interval(days => $2), 50)`, [E.id, daysAgo]);
}

const post = (path, cookie, body, headers = {}) =>
  request(app).post(path).set('Host', LEARN).set('Cookie', cookie || '').set(headers).send(body);
const paid = (body, secret = 'test-internal-secret') =>
  post('/api/internal/course/final-rewrite-paid', '', body, secret ? { 'x-internal-secret': secret } : {});

beforeAll(async () => {
  await cleanEnrollments();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await makeUser('admin');
  await makeUser('other');
  const uid = await makeUser('student');
  ({ rows: [E] } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '200 days') RETURNING *`, [uid]));
  for (let ch = 1; ch <= 56; ch++) {
    await pool.query(`INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, started_at, submitted_at, score_pct)
      VALUES ($1,'chapter_quiz',$2,1, now() - interval '90 days', now() - interval '90 days', 80)`, [E.id, ch]);
  }
  for (let u = 1; u <= 12; u++) {
    await pool.query(`INSERT INTO course_attempts (enrollment_id, kind, unit_num, attempt_no, started_at, submitted_at, score_pct)
      VALUES ($1,'unit_test',$2,1, now() - interval '90 days', now() - interval '90 days', 80)`, [E.id, u]);
  }
});

beforeEach(async () => {
  jest.clearAllMocks();
  await pool.query('DELETE FROM course_final_rewrites WHERE enrollment_id = $1', [E.id]);
});

afterAll(async () => {
  await cleanEnrollments();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

describe('final rewrites', () => {
  it('checkout refused unless payment_required', async () => {
    await setFinal(null);
    const res = await post('/api/course/C4A/final/rewrite-checkout', cookies.student, {});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ state: 'open' });
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('checkout creates a session with purpose metadata', async () => {
    await setFinal(30);
    const res = await post('/api/course/C4A/final/rewrite-checkout', cookies.student, {});
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ url: 'https://checkout.stripe.test/s' });
    const args = mockStripe.checkout.sessions.create.mock.calls[0][0];
    expect(args).toMatchObject({
      mode: 'payment',
      line_items: [{ price: 'price_rewrite_test', quantity: 1 }],
      metadata: { purpose: 'course_final_rewrite', userId: String(ids.student), enrollmentId: String(E.id) },
    });
    expect(args.success_url).toMatch(/\/course\/C4A\/final\?rewrite=success$/);
    expect(args.cancel_url).toMatch(/\/course\/C4A\/final\?rewrite=cancelled$/);
  });

  it('paid route: no secret -> 401; records once; duplicate is a no-op', async () => {
    const body = { userId: ids.student, enrollmentId: E.id, stripeSessionId: 'cs_test_rw1' };
    expect((await paid(body, null)).status).toBe(401);
    expect((await paid(body, 'wrong')).status).toBe(401);
    const first = await paid(body);
    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBe(false);
    const again = await paid(body);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    const { rows } = await pool.query('SELECT * FROM course_final_rewrites WHERE enrollment_id = $1', [E.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'stripe', stripe_session_id: 'cs_test_rw1' });
    expect((await paid({ ...body, userId: ids.other, stripeSessionId: 'cs_test_rw2' })).status).toBe(404);
  });

  it('paid rewrite after 21 days opens the final', async () => {
    await setFinal(30);
    expect((await loadProgress(E)).final.state).toBe('payment_required');
    await rewrites.recordStripeRewrite({ userId: ids.student, enrollmentId: E.id, stripeSessionId: 'cs_test_rw3' });
    expect((await loadProgress(E)).final).toMatchObject({ state: 'open', left: 1 });
    await setFinal(5);
    expect((await loadProgress(E)).final.state).toBe('waiting');
  });

  it('instructor grant works without Stripe', async () => {
    await setFinal(30);
    expect((await post('/api/course/admin/rewrites', cookies.student, { enrollmentId: E.id, reason: 'x' })).status).toBe(403);
    expect((await post('/api/course/admin/rewrites', cookies.admin, { enrollmentId: E.id })).status).toBe(400);
    const res = await post('/api/course/admin/rewrites', cookies.admin, { enrollmentId: E.id, reason: 'Illness on exam day' });
    expect(res.status).toBe(201);
    const { rows } = await pool.query('SELECT * FROM course_final_rewrites WHERE enrollment_id = $1', [E.id]);
    expect(rows[0]).toMatchObject({ source: 'instructor', stripe_session_id: null, granted_by: 'course-rw-admin@example.com', reason: 'Illness on exam day' });
    expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect((await loadProgress(E)).final.state).toBe('open');
  });
});
