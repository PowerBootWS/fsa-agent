// Plan 3 Task 4: exam mode. Release code start, fixed form assignment, final
// submit (score only), course lockout during the final, invigilator attestation,
// instructor review.
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
process.env.ADMIN_EMAILS = 'course-fex-admin@example.com';
jest.mock('axios');
jest.mock('fsa-common', () => ({
  ...jest.requireActual('fsa-common'),
  email: { sendEmail: jest.fn().mockResolvedValue({}) },
  telegram: { notifyOwner: jest.fn().mockResolvedValue(true) },
}));
const crypto = require('crypto');
const request = require('supertest');
const axios = require('axios');
const { telegram } = require('fsa-common');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const finals = require('../src/services/course/finals');
const { submitAttempt, getAttempt } = require('../src/services/course/attempts');
const { loadProgress } = require('../src/services/course/progress');
const { albertaDate } = require('../src/config/fourthClassCourse');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-fex-%@example.com';
const MARK = 'course-fex fixture';
const CODE = 'ABCD2345';
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const cookies = {};
let E; // enrollment ready for its final
let invId;
const formIds = [];
const formItems = {};
const NOW = new Date();
const rngFirst = () => 0;

async function makeUser(tag) {
  const em = `course-fex-${tag}@example.com`;
  const token = `test-token-${em}`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token) VALUES ($1,'Robin','Writer',$2) RETURNING id`,
    [em, token]);
  cookies[tag] = `fsa_session=${token}`;
  return u.id;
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

async function makeForm(label, status = 'frozen') {
  const { rows: [f] } = await pool.query(
    `INSERT INTO course_forms (course_code, kind, form_label, status, time_limit_minutes, blueprint)
     VALUES ('C4A','final',$1,$2,60,'{"units":{"1":3}}') RETURNING id`, [`FEX-${label}`, status]);
  formIds.push(f.id);
  formItems[label] = { id: f.id, items: [] };
  for (let p = 1; p <= 3; p++) {
    const { rows: [i] } = await pool.query(
      `INSERT INTO course_items (course_code, unit_num, use, question_text, options, correct_answer, status)
       VALUES ('C4A',1,'final',$1,'["w","x","y","z"]',1,'approved') RETURNING id`, [`${MARK} ${label} ${p}`]);
    await pool.query(`INSERT INTO course_form_items (form_id, position, item_id) VALUES ($1,$2,$3)`, [f.id, p, i.id]);
    formItems[label].items.push(i.id);
  }
}

const cleanEnrollments = () => pool.query(
  `DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
const cleanForms = async () => {
  await pool.query(`DELETE FROM course_forms WHERE course_code = 'C4A' AND form_label LIKE 'FEX-%'`);
  await pool.query(`DELETE FROM course_items WHERE question_text LIKE $1`, [`${MARK}%`]);
};

beforeAll(async () => {
  await cleanEnrollments();
  await cleanForms();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await makeUser('admin');
  const uid = await makeUser('student');
  const { rows: [e] } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '60 days') RETURNING *`, [uid]);
  E = e;
  await passEverything(E.id);
  const { rows: [inv] } = await pool.query(
    `INSERT INTO course_invigilators (enrollment_id, name, organization, email, status)
     VALUES ($1,'Ivy Invig','City College','ivy@example.com','approved') RETURNING id`, [E.id]);
  invId = inv.id;
  await makeForm('F01');
  await makeForm('F02');
  await makeForm('DRAFT', 'draft');
});

beforeEach(async () => {
  jest.clearAllMocks();
  await pool.query(`DELETE FROM course_final_sittings WHERE enrollment_id = $1`, [E.id]);
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1 AND kind = 'final'`, [E.id]);
  await pool.query(`DELETE FROM course_final_rewrites WHERE enrollment_id = $1`, [E.id]);
  await pool.query(`UPDATE course_forms SET status = 'frozen' WHERE id = ANY($1::int[]) AND form_label <> 'FEX-DRAFT'`, [formIds]);
});

afterAll(async () => {
  await cleanEnrollments();
  await cleanForms();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

const TOKEN = 'a'.repeat(64);
async function bookToday({ date = albertaDate(NOW), status = 'booked', failures = 0 } = {}) {
  const { rows: [s] } = await pool.query(
    `INSERT INTO course_final_sittings (enrollment_id, invigilator_id, sitting_date, status, code_hash, code_failures, attest_token_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [E.id, invId, date, status, sha(CODE), failures, sha(TOKEN)]);
  return s.id;
}
const opts = (extra = {}) => ({ db: pool, now: NOW, rng: rngFirst, ...extra });
async function expectHttp(promise, status) {
  await expect(promise).rejects.toMatchObject({ status });
  return promise.catch(e => e);
}
const sittingRow = async id => (await pool.query(`SELECT * FROM course_final_sittings WHERE id = $1`, [id])).rows[0];
const answers = (q, right) => q.questions.map((x, i) => ({ position: x.position, chosen: i < right ? 1 : 0 }));
const cleanAttestation = { invigilatorName: 'Ivy Invig', idChecked: true, idType: "Driver's licence", conditionsMet: true, incidents: '' };

describe('starting the final', () => {
  it('no sitting today -> 404', async () => {
    await bookToday({ date: albertaDate(new Date(NOW.getTime() + 2 * 86400e3)) });
    await expectHttp(finals.startFinal(E, { code: CODE }, opts()), 404);
  });

  it('wrong code -> 403; five wrong -> locked and alert', async () => {
    const id = await bookToday();
    for (let i = 0; i < 4; i++) await expectHttp(finals.startFinal(E, { code: 'WRONG123' }, opts()), 403);
    expect((await sittingRow(id)).code_failures).toBe(4);
    await expectHttp(finals.startFinal(E, { code: 'WRONG123' }, opts()), 403);
    expect((await sittingRow(id)).status).toBe('locked');
    expect(telegram.notifyOwner).toHaveBeenCalledWith(expect.stringMatching(/locked/i));
    await expectHttp(finals.startFinal(E, { code: CODE }, opts()), 423);
  });

  it('code works only on the sitting date (Alberta)', async () => {
    await bookToday();
    await expectHttp(finals.startFinal(E, { code: CODE }, opts({ now: new Date(NOW.getTime() + 86400e3) })), 404);
  });

  it('right code starts a frozen final form in fixed order, never a draft', async () => {
    const id = await bookToday();
    const s = await finals.startFinal(E, { code: ` ${CODE.toLowerCase()} ` }, opts());
    expect(s).toMatchObject({ kind: 'final', attemptNo: 1, limitSeconds: 3600 });
    const { rows: [a] } = await pool.query(`SELECT form_id, item_ids FROM course_attempts WHERE id = $1`, [s.attemptId]);
    expect(a).toEqual({ form_id: formItems.F01.id, item_ids: formItems.F01.items });
    expect(s.questions.map(q => q.options)).toEqual([['w', 'x', 'y', 'z'], ['w', 'x', 'y', 'z'], ['w', 'x', 'y', 'z']]);
    expect(await sittingRow(id)).toMatchObject({ status: 'in_progress', attempt_id: s.attemptId });
  });

  it('refresh resumes the same final', async () => {
    await bookToday();
    const s1 = await finals.startFinal(E, { code: CODE }, opts());
    const s2 = await finals.startFinal(E, { code: '' }, opts({ now: new Date(NOW.getTime() + 60e3) }));
    expect(s2.attemptId).toBe(s1.attemptId);
    expect(s2.resumed).toBe(true);
  });

  it('never a form the student has had; none left -> 503 and alert', async () => {
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, attempt_no, form_id, item_ids, started_at, submitted_at, score_pct)
       VALUES ($1,'final',1,$2,$3, now() - interval '30 days', now() - interval '30 days', 40)`,
      [E.id, formItems.F01.id, formItems.F01.items]);
    await bookToday();
    const s = await finals.startFinal(E, { code: CODE }, opts());
    const { rows: [a] } = await pool.query(`SELECT form_id, attempt_no FROM course_attempts WHERE id = $1`, [s.attemptId]);
    expect(a).toEqual({ form_id: formItems.F02.id, attempt_no: 2 });

    await pool.query(`DELETE FROM course_final_sittings WHERE enrollment_id = $1`, [E.id]);
    await pool.query(`DELETE FROM course_attempts WHERE id = $1`, [s.attemptId]);
    await pool.query(`UPDATE course_forms SET status = 'retired' WHERE id = $1`, [formItems.F02.id]);
    await bookToday();
    const e = await expectHttp(finals.startFinal(E, { code: CODE }, opts()), 503);
    expect(e.body.error).toMatch(/No exam form is available/);
    expect(telegram.notifyOwner).toHaveBeenCalledWith(expect.stringMatching(/form/i));
  });
});

describe('submitting and reviewing the final', () => {
  it('final submit and reads expose no per-question results', async () => {
    await bookToday();
    const s = await finals.startFinal(E, { code: CODE }, opts());
    const r = await submitAttempt(E, s.attemptId, answers(s, 2), opts({ now: new Date(NOW.getTime() + 60e3) }));
    expect(r).toEqual({ scorePct: 66.67, passed: true, provisional: true });
    const g = await getAttempt(E, s.attemptId, opts());
    const p = await loadProgress(E, pool, NOW);
    for (const body of [r, g, p]) expect(JSON.stringify(body)).not.toMatch(/"results"|"correct"|correctAnswer/);
  });

  it('score does not count until the attestation accepts it', async () => {
    const id = await bookToday();
    const s = await finals.startFinal(E, { code: CODE }, opts());
    await submitAttempt(E, s.attemptId, answers(s, 3), opts({ now: new Date(NOW.getTime() + 60e3) }));
    expect((await sittingRow(id)).status).toBe('submitted');
    let p = await loadProgress(E, pool, NOW);
    expect(p.final).toMatchObject({ state: 'pending', bestPct: null });
    await finals.attest(TOKEN, cleanAttestation, opts());
    expect((await sittingRow(id)).status).toBe('accepted');
    p = await loadProgress(E, pool, NOW);
    expect(p.final).toMatchObject({ state: 'passed', bestPct: 100 });
    expect(p.grade.complete).toBe(true);
  });

  it('attestation with incidents -> flagged and alert; admin void keeps it used, no score', async () => {
    const id = await bookToday();
    const s = await finals.startFinal(E, { code: CODE }, opts());
    await submitAttempt(E, s.attemptId, answers(s, 3), opts({ now: new Date(NOW.getTime() + 60e3) }));
    await finals.attest(TOKEN, { ...cleanAttestation, incidents: 'Phone found on desk' }, opts());
    expect((await sittingRow(id)).status).toBe('flagged');
    expect(telegram.notifyOwner).toHaveBeenCalledWith(expect.stringContaining('Phone found on desk'));
    await finals.decideSitting(id, { accept: false, note: 'phone', by: 'admin' }, opts());
    expect((await sittingRow(id)).status).toBe('voided');
    const p = await loadProgress(E, pool, NOW);
    expect(p.final).toMatchObject({ state: 'payment_required', bestPct: null, used: 1 });
  });

  it('attestation before the exam ends -> 409; token expires 7 days after the date; one use', async () => {
    const id = await bookToday();
    await expectHttp(finals.attest(TOKEN, cleanAttestation, opts()), 409);
    const s = await finals.startFinal(E, { code: CODE }, opts());
    await expectHttp(finals.attest(TOKEN, cleanAttestation, opts()), 409);
    await submitAttempt(E, s.attemptId, answers(s, 1), opts({ now: new Date(NOW.getTime() + 60e3) }));
    await expectHttp(finals.attest(TOKEN, cleanAttestation, opts({ now: new Date(NOW.getTime() + 8 * 86400e3) })), 410);
    await expectHttp(finals.attest(TOKEN, { ...cleanAttestation, invigilatorName: '' }, opts()), 400);
    await finals.attest(TOKEN, cleanAttestation, opts());
    await expectHttp(finals.attest(TOKEN, cleanAttestation, opts()), 409);
    await expectHttp(finals.attest('b'.repeat(64), cleanAttestation, opts()), 404);
    expect((await sittingRow(id)).attestation).toMatchObject({ invigilatorName: 'Ivy Invig', idChecked: true });
  });
});

describe('exam mode routes', () => {
  const get = (path, c) => request(app).get(path).set('Host', LEARN).set('Cookie', c || '');
  const post = (path, c, body) => request(app).post(path).set('Host', LEARN).set('Cookie', c || '').send(body);

  it('during an open final: course lessons, media and the tutor on any paper -> 423', async () => {
    await bookToday();
    const start = await post('/api/course/C4A/final/start', cookies.student, { code: CODE });
    expect(start.status).toBe(201);
    expect((await get('/api/v2/lesson/C4A-1-1', cookies.student)).status).toBe(423);
    expect((await get('/media/C4A-1-1/slide-000.mp3', cookies.student)).status).toBe(423);
    expect((await post('/api/chat', cookies.student, { lessonId: 'C4A-1-1', message: 'hi' })).status).toBe(423);
    expect((await post('/api/chat', cookies.student, { lessonId: '2B1-1-1', message: 'hi' })).status).toBe(423);
    expect(axios.post).not.toHaveBeenCalled();
    const submit = await post(`/api/course/C4A/attempts/${start.body.attemptId}/submit`, cookies.student,
      { answers: answers(start.body, 3) });
    expect(submit.body).toEqual({ scorePct: 100, passed: true, provisional: true });
    expect((await get('/api/v2/lesson/C4A-1-1', cookies.student)).status).not.toBe(423);
  });

  it('invigilate GET shows no email and no score; POST attests', async () => {
    await bookToday();
    const start = await post('/api/course/C4A/final/start', cookies.student, { code: CODE });
    await post(`/api/course/C4A/attempts/${start.body.attemptId}/submit`, cookies.student, { answers: answers(start.body, 3) });
    const view = await get(`/api/invigilate/${TOKEN}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ studentName: 'Robin Writer', courseName: 'Fourth Class Part A', canAttest: true });
    expect(JSON.stringify(view.body)).not.toMatch(/@|score/i);
    expect((await post(`/api/invigilate/${TOKEN}/attestation`, '', cleanAttestation)).status).toBe(200);
    expect((await get('/api/invigilate/nope')).status).toBe(404);
  });

  it('admin decision route needs admin', async () => {
    const id = await bookToday({ status: 'flagged' });
    expect((await post(`/api/course/admin/sittings/${id}/decision`, cookies.student, { accept: true })).status).toBe(403);
    expect((await post(`/api/course/admin/sittings/${id}/decision`, cookies.admin, { accept: true })).status).toBe(200);
  });
});

describe('review fixes', () => {
  async function finalAttempt({ hoursAgo = 0, submitted = false, label = 'F01', enrollmentId = E.id } = {}) {
    const started = new Date(NOW.getTime() - hoursAgo * 3600e3);
    const { rows: [a] } = await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, attempt_no, form_id, item_ids, started_at, submitted_at, score_pct)
       VALUES ($1,'final',(SELECT coalesce(max(attempt_no),0)+1 FROM course_attempts WHERE enrollment_id = $1 AND kind = 'final'),$2,$3,$4,$5,$6) RETURNING id`,
      [enrollmentId, formItems[label].id, formItems[label].items, started, submitted ? started : null, submitted ? 67 : null]);
    return a.id;
  }

  it('a final read after submit or after time is up carries no questions', async () => {
    await bookToday();
    const start = await finals.startFinal(E, { code: CODE }, opts());
    const open = await getAttempt(E, start.attemptId, opts());
    expect(open.questions).toHaveLength(3);
    await submitAttempt(E, start.attemptId, answers(start, 2), opts());
    const after = await getAttempt(E, start.attemptId, opts());
    expect(after).not.toHaveProperty('questions');
    expect(after).toMatchObject({ submitted: true, provisional: true });
    const expired = await finalAttempt({ hoursAgo: 5 });
    expect(await getAttempt(E, expired, opts())).not.toHaveProperty('questions');
    const res = await request(app).get(`/api/course/C4A/attempts/${expired}`).set('Host', LEARN).set('Cookie', cookies.student);
    expect(JSON.stringify(res.body)).not.toMatch(/course-fex fixture/);
  });

  it('a timed-out in_progress sitting can be voided; an open one cannot', async () => {
    const live = await bookToday({ status: 'in_progress' });
    await pool.query('UPDATE course_final_sittings SET attempt_id = $2 WHERE id = $1', [live, await finalAttempt({ hoursAgo: 0 })]);
    await expectHttp(finals.decideSitting(live, { accept: false, note: 'x', by: 'admin' }, opts()), 409);
    await pool.query(`DELETE FROM course_final_sittings WHERE id = $1`, [live]);
    await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1 AND kind = 'final'`, [E.id]);
    const dead = await bookToday({ status: 'in_progress' });
    await pool.query('UPDATE course_final_sittings SET attempt_id = $2 WHERE id = $1', [dead, await finalAttempt({ hoursAgo: 5 })]);
    await finals.decideSitting(dead, { accept: false, note: 'walked out', by: 'admin' }, opts());
    expect((await sittingRow(dead)).status).toBe('voided');
    expect((await loadProgress(E, pool, NOW)).final.state).not.toBe('pending');
  });

  it('accepting a sitting with no invigilator report waits for the attestation window and needs a note', async () => {
    const id = await bookToday({ status: 'submitted' });
    await pool.query('UPDATE course_final_sittings SET attempt_id = $2 WHERE id = $1', [id, await finalAttempt({ submitted: true })]);
    await expectHttp(finals.decideSitting(id, { accept: true, note: 'ok', by: 'admin' }, opts()), 409);
    const later = { now: new Date(NOW.getTime() + 9 * 86400e3) };
    await expectHttp(finals.decideSitting(id, { accept: true, by: 'admin' }, opts(later)), 400);
    await finals.decideSitting(id, { accept: true, note: 'invigilator unreachable, confirmed by phone', by: 'admin' }, opts(later));
    expect((await sittingRow(id)).status).toBe('accepted');
  });

  it('never assigns another version of a form label already written, even under an earlier enrollment', async () => {
    const { rows: [v2] } = await pool.query(
      `INSERT INTO course_forms (course_code, kind, form_label, version, status, time_limit_minutes, blueprint)
       VALUES ('C4A','final','FEX-F01',2,'frozen',60,'{"units":{"1":3}}') RETURNING id`);
    formIds.push(v2.id);
    for (let p = 1; p <= 3; p++) {
      await pool.query(`INSERT INTO course_form_items (form_id, position, item_id) VALUES ($1,$2,$3)`, [v2.id, p, formItems.F01.items[p - 1]]);
    }
    const { rows: [old] } = await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1,'C4A','expired','2025-01-01','2026-01-01') RETURNING id`, [E.user_id]);
    try {
      await finalAttempt({ submitted: true, label: 'F01', enrollmentId: old.id });
      await finalAttempt({ submitted: true, label: 'F02' });
      await pool.query(`INSERT INTO course_final_rewrites (enrollment_id, source, granted_by, reason) VALUES ($1,'instructor','t','t')`, [E.id]);
      await bookToday();
      await expectHttp(finals.startFinal(E, { code: CODE }, opts({ rng: () => 0.99 })), 503);
    } finally {
      await pool.query('DELETE FROM course_enrollments WHERE id = $1', [old.id]);
      await pool.query('DELETE FROM course_forms WHERE id = $1', [v2.id]);
    }
  });

  it('during an open final: exam-prep content, past quizzes and new quizzes are closed too', async () => {
    const { rows: [quiz] } = await pool.query(
      `SELECT id FROM course_attempts WHERE enrollment_id = $1 AND kind = 'chapter_quiz' LIMIT 1`, [E.id]);
    await bookToday();
    const start = await request(app).post('/api/course/C4A/final/start').set('Host', LEARN).set('Cookie', cookies.student).send({ code: CODE });
    expect(start.status).toBe(201);
    const get = p => request(app).get(p).set('Host', LEARN).set('Cookie', cookies.student);
    expect((await get('/api/v2/lesson/4A-1-1')).status).toBe(423);
    expect((await get('/api/lesson/4A-1-1')).status).toBe(423);
    expect((await get('/api/attempts')).status).toBe(423);
    expect((await get('/media/4A-1-1/slide-000.mp3')).status).toBe(423);
    expect((await get(`/api/course/C4A/attempts/${quiz.id}`)).status).toBe(423);
    expect((await request(app).post('/api/course/C4A/attempts').set('Host', LEARN).set('Cookie', cookies.student)
      .send({ kind: 'chapter_quiz', chapterNum: 1 })).status).toBe(423);
    // The final itself stays reachable.
    expect((await get(`/api/course/C4A/attempts/${start.body.attemptId}`)).status).toBe(200);
    expect((await get('/api/course/C4A/final')).status).toBe(200);
  });
});
