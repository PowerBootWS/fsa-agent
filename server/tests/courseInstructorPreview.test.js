/**
 * Phase 4 Task 8: an instructor (ADMIN_EMAILS) may open any Fourth Class course
 * lesson, its media and the tutor with no enrollment and no gating, so course
 * content can be reviewed before quizzes exist. Students are unchanged, and the
 * final-exam lockout still applies to the instructor too.
 */
process.env.ADMIN_EMAILS = 'course-ipv-admin@example.com';
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
const fs = require('fs');
const os = require('os');
const path = require('path');
const MEDIA = fs.mkdtempSync(path.join(os.tmpdir(), 'fsa-course-ipv-'));
process.env.MEDIA_DIR = MEDIA;
for (const dir of ['C4A-5-1', 'C4A-1-1']) {
  fs.mkdirSync(path.join(MEDIA, dir), { recursive: true });
  fs.writeFileSync(path.join(MEDIA, dir, 'slide-000.mp3'), 'fixture');
}
jest.mock('axios');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const app = require('../src/index');
const { checkCourseContent } = require('../src/services/course/access');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-ipv-%@example.com';
const cookies = {};
const ids = {};
let formId;

async function makeUser(tag) {
  const email = `course-ipv-${tag}@example.com`;
  const token = `test-token-${email}`;
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token)
     VALUES ($1,'Course','Preview',$2) RETURNING id`, [email, token]);
  cookies[tag] = `fsa_session=${token}`;
  ids[tag] = rows[0].id;
  return rows[0].id;
}

async function cleanup() {
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id IN (SELECT e.id FROM course_enrollments e JOIN platform_users u ON u.id = e.user_id WHERE u.email LIKE $1)`, [FIXTURE]);
  await pool.query(`DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
  await pool.query(`DELETE FROM course_forms WHERE form_label = 'IPV-F01'`);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
}

beforeAll(async () => {
  await cleanup();
  await makeUser('admin');
  await makeUser('none');
  const student = await makeUser('student');
  await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months')`, [student]);
  const { rows: [f] } = await pool.query(
    `INSERT INTO course_forms (course_code, kind, form_label, status, time_limit_minutes, blueprint)
     VALUES ('C4A','final','IPV-F01','frozen',60,'{"units":{"1":3}}') RETURNING id`);
  formId = f.id;
});

afterAll(async () => {
  fs.rmSync(MEDIA, { recursive: true, force: true });
  await cleanup();
  await pool.end();
});

const get = (p, c) => request(app).get(p).set('Host', LEARN).set('Cookie', c);

describe('instructor preview', () => {
  it('admin with no enrollment opens locked chapter-5 media', async () => {
    expect((await get('/media/C4A-5-1/slide-000.mp3', cookies.admin)).status).toBe(200);
  });

  it('admin outline for C4A passes the gate (404 only because no lessons exist in the test DB)', async () => {
    const r = await get('/api/v2/course/C4A/outline', cookies.admin);
    expect([200, 404]).toContain(r.status);
    expect(r.status).not.toBe(403);
  });

  it('checkCourseContent: instructor skips enrollment and gating, reports preview', async () => {
    const r = await checkCourseContent(ids.admin, 'C4A-5-1', { db: pool, instructor: true });
    expect(r).toMatchObject({ ok: true, status: 200, preview: true, enrollment: null });
  });

  it('non-admin with no enrollment is still refused', async () => {
    expect((await get('/media/C4A-1-1/slide-000.mp3', cookies.none)).status).toBe(403);
  });

  it('enrolled student, locked chapter is still refused', async () => {
    expect((await get('/media/C4A-5-1/slide-000.mp3', cookies.student)).status).toBe(403);
  });

  it('enrolled student, unlocked chapter 1 still opens', async () => {
    expect((await get('/media/C4A-1-1/slide-000.mp3', cookies.student)).status).toBe(200);
  });

  it('admin writing a final is locked out like anyone else (423)', async () => {
    const { rows: [e] } = await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING id`, [ids.admin]);
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, attempt_no, form_id, item_ids, started_at)
       VALUES ($1,'final',1,$2,ARRAY[1,2,3], now())`, [e.id, formId]);
    expect((await get('/media/C4A-5-1/slide-000.mp3', cookies.admin)).status).toBe(423);
  });
});
