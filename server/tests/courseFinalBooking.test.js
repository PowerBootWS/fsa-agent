// Plan 3 Task 3: invigilator nomination/approval and final sitting booking.
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
process.env.ADMIN_EMAILS = 'course-fbk-admin@example.com';
jest.mock('axios');
jest.mock('fsa-common', () => ({
  ...jest.requireActual('fsa-common'),
  email: { sendEmail: jest.fn().mockResolvedValue({}) },
  telegram: { notifyOwner: jest.fn().mockResolvedValue(true) },
}));
const crypto = require('crypto');
const request = require('supertest');
const { email, telegram } = require('fsa-common');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const finals = require('../src/services/course/finals');
const { albertaDate } = require('../src/config/fourthClassCourse');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-fbk-%@example.com';
const cookies = {};
const ids = {};
let E; // enrollment ready for the final
let early; // enrollment with nothing passed
const NOW = new Date();
const dayOffset = n => albertaDate(new Date(NOW.getTime() + n * 86400e3));

async function makeUser(tag) {
  const em = `course-fbk-${tag}@example.com`;
  const token = `test-token-${em}`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token) VALUES ($1,'Sam','Tester',$2) RETURNING id`,
    [em, token]);
  cookies[tag] = `fsa_session=${token}`;
  ids[tag] = u.id;
  return u.id;
}

async function enrol(userId) {
  const { rows: [e] } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '60 days') RETURNING *`, [userId]);
  return e;
}

async function passEverything(enrollmentId) {
  for (let ch = 1; ch <= 56; ch++) {
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, started_at, submitted_at, score_pct)
       VALUES ($1,'chapter_quiz',$2,1, now() - interval '5 days', now() - interval '5 days', 80)`, [enrollmentId, ch]);
  }
  for (let u = 1; u <= 12; u++) {
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, unit_num, attempt_no, started_at, submitted_at, score_pct)
       VALUES ($1,'unit_test',$2,1, now() - interval '5 days', now() - interval '5 days', 80)`, [enrollmentId, u]);
  }
}

const cleanEnrollments = () => pool.query(
  `DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);

beforeAll(async () => {
  await cleanEnrollments();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await makeUser('admin');
  E = await enrol(await makeUser('ready'));
  await passEverything(E.id);
  early = await enrol(await makeUser('early'));
});

beforeEach(async () => {
  jest.clearAllMocks();
  await pool.query(`DELETE FROM course_final_sittings WHERE enrollment_id = ANY($1::int[])`, [[E.id, early.id]]);
  await pool.query(`DELETE FROM course_invigilators WHERE enrollment_id = ANY($1::int[])`, [[E.id, early.id]]);
});

afterAll(async () => {
  await cleanEnrollments();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

const opts = { db: pool, now: NOW };
const NOMINEE = { name: 'Pat Proctor', organization: 'Town Library', email: 'proctor@example.com', phone: '555', address: '1 Main St' };
async function approved(enrollment = E) {
  const inv = await finals.nominateInvigilator(enrollment, NOMINEE, opts);
  return finals.decideInvigilator(inv.id, { approve: true, note: '', by: 'course-fbk-admin@example.com' }, opts);
}
async function expectHttp(promise, status) {
  await expect(promise).rejects.toMatchObject({ status });
  return promise.catch(e => e);
}
const sentTo = addr => email.sendEmail.mock.calls.map(c => c[0]).filter(m => [].concat(m.to).includes(addr));

describe('invigilator nomination', () => {
  it('nominate stores and alerts Russ', async () => {
    const inv = await finals.nominateInvigilator(E, NOMINEE, opts);
    expect(inv).toMatchObject({ status: 'nominated', organization: 'Town Library' });
    expect(telegram.notifyOwner).toHaveBeenCalledWith(expect.stringContaining('Town Library'));
    expect((await finals.listInvigilators(E, opts)).map(i => i.id)).toEqual([inv.id]);
  });

  it('nomination needs a name, organization and a valid email', async () => {
    await expectHttp(finals.nominateInvigilator(E, { ...NOMINEE, email: 'nope' }, opts), 400);
    await expectHttp(finals.nominateInvigilator(E, { ...NOMINEE, organization: ' ' }, opts), 400);
  });

  it('decision emails the student', async () => {
    const inv = await finals.nominateInvigilator(E, NOMINEE, opts);
    const r = await finals.decideInvigilator(inv.id, { approve: false, note: 'Not a testing centre', by: 'admin' }, opts);
    expect(r.status).toBe('rejected');
    const mail = sentTo('course-fbk-ready@example.com');
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain('Not a testing centre');
    await expectHttp(finals.decideInvigilator(inv.id, { approve: true, by: 'admin' }, opts), 409);
  });
});

describe('booking a sitting', () => {
  it('booking needs an approved own invigilator', async () => {
    const inv = await finals.nominateInvigilator(E, NOMINEE, opts);
    await expectHttp(finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(3) }, opts), 400);
    const other = await finals.nominateInvigilator(early, NOMINEE, opts);
    await finals.decideInvigilator(other.id, { approve: true, by: 'admin' }, opts);
    await expectHttp(finals.bookSitting(E, { invigilatorId: other.id, sittingDate: dayOffset(3) }, opts), 400);
  });

  it('booking date must be tomorrow or later and before access ends', async () => {
    const inv = await approved();
    await expectHttp(finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(0) }, opts), 400);
    await expectHttp(finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(90) }, opts), 400);
    await expectHttp(finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: '2027-02-31' }, opts), 400);
  });

  it('booking emails the code to the invigilator only; the code is stored hashed', async () => {
    const inv = await approved();
    email.sendEmail.mockClear();
    const s = await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(3) }, opts);
    expect(s).toMatchObject({ status: 'booked', sittingDate: dayOffset(3) });
    const [toInvigilator] = sentTo('proctor@example.com');
    const code = /release code: ([A-Z2-9]{8})/i.exec(toInvigilator.text)[1];
    expect(toInvigilator.text).toMatch(/\/invigilate\/[0-9a-f]{64}/);
    const [toStudent] = sentTo('course-fbk-ready@example.com');
    expect(toStudent.text).not.toContain(code);
    const { rows: [row] } = await pool.query(`SELECT code_hash FROM course_final_sittings WHERE id = $1`, [s.id]);
    expect(row.code_hash).toBe(crypto.createHash('sha256').update(code).digest('hex'));
  });

  it('second live sitting -> 409', async () => {
    const inv = await approved();
    await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(3) }, opts);
    const e = await expectHttp(finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(4) }, opts), 409);
    expect(e.body.state).toBe('pending');
  });

  it('final not open -> 409 with state', async () => {
    const inv = await approved(early);
    const e = await expectHttp(finals.bookSitting(early, { invigilatorId: inv.id, sittingDate: dayOffset(3) }, opts), 409);
    expect(e.body.state).toBe('locked');
  });

  it('cancel before the date only', async () => {
    const inv = await approved();
    const s = await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(1) }, opts);
    const onTheDay = { db: pool, now: new Date(NOW.getTime() + 86400e3) };
    await expectHttp(finals.cancelSitting(E, s.id, onTheDay), 409);
    await expect(finals.cancelSitting(E, s.id, opts)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('a past booked sitting reads as missed and allows a new booking', async () => {
    const inv = await approved();
    const s = await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(1) }, opts);
    const later = { db: pool, now: new Date(NOW.getTime() + 3 * 86400e3) };
    const list = await finals.listSittings({ enrollment: E }, later);
    expect(list.find(x => x.id === s.id).status).toBe('missed');
    const again = await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(5) }, later);
    expect(again.status).toBe('booked');
  });

  it('reissue unlocks and emails a new code', async () => {
    const inv = await approved();
    const s = await finals.bookSitting(E, { invigilatorId: inv.id, sittingDate: dayOffset(3) }, opts);
    await pool.query(`UPDATE course_final_sittings SET status = 'locked', code_failures = 5 WHERE id = $1`, [s.id]);
    const before = (await pool.query(`SELECT code_hash FROM course_final_sittings WHERE id = $1`, [s.id])).rows[0].code_hash;
    email.sendEmail.mockClear();
    await finals.reissueCode(s.id, 'admin', opts);
    const { rows: [row] } = await pool.query(`SELECT status, code_failures, code_hash FROM course_final_sittings WHERE id = $1`, [s.id]);
    expect(row).toMatchObject({ status: 'booked', code_failures: 0 });
    expect(row.code_hash).not.toBe(before);
    expect(sentTo('proctor@example.com')).toHaveLength(1);
  });
});

describe('final booking routes', () => {
  const get = (path, c) => request(app).get(path).set('Host', LEARN).set('Cookie', c);
  const post = (path, c, body) => request(app).post(path).set('Host', LEARN).set('Cookie', c).send(body);

  it('student nominates and books; admin approves and sees the sitting', async () => {
    const nom = await post('/api/course/C4A/final/invigilators', cookies.ready, NOMINEE);
    expect(nom.status).toBe(201);
    expect((await post(`/api/course/admin/invigilators/${nom.body.id}/decision`, cookies.ready, { approve: true })).status).toBe(403);
    expect((await post(`/api/course/admin/invigilators/${nom.body.id}/decision`, cookies.admin, { approve: true })).status).toBe(200);
    const book = await post('/api/course/C4A/final/sittings', cookies.ready, { invigilatorId: nom.body.id, sittingDate: dayOffset(3) });
    expect(book.status).toBe(201);
    const view = await get('/api/course/C4A/final', cookies.ready);
    expect(view.status).toBe(200);
    expect(view.body.final.state).toBe('pending');
    expect(view.body.sittings[0]).toMatchObject({ status: 'booked', organization: 'Town Library' });
    expect(JSON.stringify(view.body)).not.toMatch(/code_hash|attest_token/);
    const admin = await get('/api/course/admin/finals', cookies.admin);
    expect(admin.body.sittings.find(x => x.id === book.body.id)).toMatchObject({ studentEmail: 'course-fbk-ready@example.com', enrollmentId: E.id });
    expect((await post(`/api/course/C4A/final/sittings/${book.body.id}/cancel`, cookies.ready, {})).status).toBe(200);
  });
});

describe('booking review fixes', () => {
  beforeEach(async () => {
    await pool.query(`INSERT INTO course_invigilators (enrollment_id, name, organization, email, status)
      VALUES ($1,'Ann Approved','Library','ann@example.com','approved')`, [E.id]);
  });
  const invOf = async () => (await pool.query(`SELECT id FROM course_invigilators WHERE enrollment_id = $1`, [E.id])).rows[0].id;

  it('the last calendar day of access cannot be booked (the exam could run past midnight)', async () => {
    const lastDay = albertaDate(new Date(new Date(E.access_expires_at).getTime() - 1000));
    const e = await finals.bookSitting(E, { invigilatorId: await invOf(), sittingDate: lastDay }, { db: pool, now: NOW }).catch(x => x);
    expect(e.status).toBe(400);
  });

  it('a failed release-code email alerts the owner', async () => {
    email.sendEmail.mockRejectedValueOnce(new Error('gmail down'));
    await finals.bookSitting(E, { invigilatorId: await invOf(), sittingDate: dayOffset(3) }, { db: pool, now: NOW });
    expect(telegram.notifyOwner).toHaveBeenCalledWith(expect.stringMatching(/release code/i));
  });
});

