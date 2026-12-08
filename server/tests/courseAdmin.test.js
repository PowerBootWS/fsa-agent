// Plan 2 Task 3: admin enrol/grant routes, /me courses, attempt routes through
// the real app (cookie auth, learn host).
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
process.env.ADMIN_EMAILS = 'course-adm-admin@example.com';
jest.mock('axios');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-adm-%@example.com';
const MARK = 'course-adm fixture';
const cookies = {};
const ids = {};

async function makeUser(tag) {
  const email = `course-adm-${tag}@example.com`;
  const token = `test-token-${email}`;
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token)
     VALUES ($1,'Course','Admin',$2) RETURNING id`, [email, token]);
  cookies[tag] = `fsa_session=${token}`;
  ids[tag] = rows[0].id;
}

const cleanEnrollments = () => pool.query(
  `DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);

beforeAll(async () => {
  await cleanEnrollments();
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  for (const t of ['admin', 'student', 'plain']) await makeUser(t);
  for (let i = 0; i < 10; i++) {
    await pool.query(
      `INSERT INTO course_items (course_code, unit_num, chapter_num, use, question_text, options, correct_answer, status)
       VALUES ('C4A',1,1,'chapter_quiz',$1,'["a","b"]',0,'approved')`, [`${MARK} ${i}`]);
  }
});

afterAll(async () => {
  await cleanEnrollments();
  await pool.query(`DELETE FROM course_items WHERE question_text LIKE $1`, [`${MARK}%`]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

const post = (path, c, body) => request(app).post(path).set('Host', LEARN).set('Cookie', c).send(body);
const get = (path, c) => request(app).get(path).set('Host', LEARN).set('Cookie', c);
const enrolBody = { email: 'Course-Adm-Student@example.com', courseCode: 'C4A', intakeDate: '2026-12-01' };

describe('course admin routes', () => {
  it('non-admin -> 403 on both admin routes', async () => {
    expect((await post('/api/course/admin/enrollments', cookies.plain, enrolBody)).status).toBe(403);
    expect((await post('/api/course/admin/grants', cookies.plain, {})).status).toBe(403);
  });

  it('admin enrols by email; duplicate -> 409; unknown email -> 404', async () => {
    const res = await post('/api/course/admin/enrollments', cookies.admin, enrolBody);
    expect(res.status).toBe(201);
    expect(res.body.user_id).toBe(ids.student);
    expect(res.body.created_by).toBe('course-adm-admin@example.com');
    expect((await post('/api/course/admin/enrollments', cookies.admin, enrolBody)).status).toBe(409);
    expect((await post('/api/course/admin/enrollments', cookies.admin, { ...enrolBody, email: 'course-adm-nobody@example.com' })).status).toBe(404);
    expect((await post('/api/course/admin/enrollments', cookies.admin, { ...enrolBody, intakeDate: 'soon' })).status).toBe(400);
  });

  it('grant is stored with granted_by = admin email; bad shape -> 400', async () => {
    const { rows: [e] } = await pool.query(`SELECT id FROM course_enrollments WHERE user_id = $1`, [ids.student]);
    const res = await post('/api/course/admin/grants', cookies.admin,
      { enrollmentId: e.id, kind: 'chapter_quiz', chapterNum: 1, extra: 1, reason: 'illness' });
    expect(res.status).toBe(201);
    expect(res.body.granted_by).toBe('course-adm-admin@example.com');
    expect((await post('/api/course/admin/grants', cookies.admin,
      { enrollmentId: e.id, kind: 'chapter_quiz', extra: 1, reason: 'x' })).status).toBe(400);
    expect((await post('/api/course/admin/grants', cookies.admin,
      { enrollmentId: e.id, kind: 'chapter_quiz', chapterNum: 1, extra: 1, reason: '' })).status).toBe(400);
  });

  it('/api/platform/me lists the course', async () => {
    const res = await get('/api/platform/me', cookies.student);
    expect(res.status).toBe(200);
    expect(res.body.courses).toEqual([expect.objectContaining({ courseCode: 'C4A', status: 'active' })]);
    expect((await get('/api/platform/me', cookies.plain)).body.courses).toEqual([]);
  });

  it('/me returns is_admin true only for ADMIN_EMAILS', async () => {
    expect((await get('/api/platform/me', cookies.admin)).body.is_admin).toBe(true);
    expect((await get('/api/platform/me', cookies.plain)).body.is_admin).toBe(false);
  });

  it('student starts, resumes and submits a chapter quiz', async () => {
    const s = await post('/api/course/C4A/attempts', cookies.student, { kind: 'chapter_quiz', chapterNum: 1 });
    expect(s.status).toBe(201);
    expect(s.body.questions).toHaveLength(10);
    const again = await post('/api/course/C4A/attempts', cookies.student, { kind: 'chapter_quiz', chapterNum: 1 });
    expect(again.status).toBe(200);
    expect(again.body.attemptId).toBe(s.body.attemptId);
    expect((await get(`/api/course/C4A/attempts/${s.body.attemptId}`, cookies.student)).status).toBe(200);
    const answers = s.body.questions.map(q => ({ position: q.position, chosen: 0 }));
    const r = await post(`/api/course/C4A/attempts/${s.body.attemptId}/submit`, cookies.student, { answers });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ scorePct: 100, passed: true });
    expect((await post(`/api/course/C4A/attempts/${s.body.attemptId}/submit`, cookies.student, { answers })).status).toBe(409);
  });

  it('not enrolled -> 403; past expiry -> 403', async () => {
    expect((await post('/api/course/C4A/attempts', cookies.plain, { kind: 'chapter_quiz', chapterNum: 1 })).status).toBe(403);
    await pool.query(`UPDATE course_enrollments SET access_expires_at = now() - interval '1 minute' WHERE user_id = $1`, [ids.student]);
    expect((await post('/api/course/C4A/attempts', cookies.student, { kind: 'chapter_quiz', chapterNum: 2 })).status).toBe(403);
  });
});
