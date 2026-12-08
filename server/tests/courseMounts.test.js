/**
 * Plan 2 Task 2: course-only students (no subscription) are admitted on the
 * lesson/tutor mounts only, and only to their own course's unlocked content.
 *
 * Route audit of the widened mounts (every route has a per-request guard):
 *   /api/v2/lesson      GET  /:lessonCode               requirePaperEntitlement(lessonCode)
 *   /api/v2/session     POST /                          requirePaperEntitlement(body.lesson_code)
 *                       PATCH /:id                      ownership (session learner = req.user.email)
 *   /api/v2/checkpoint  POST /                          requirePaperEntitlement(body.lesson_code)
 *   /api/v2/course      GET  /:courseId/outline         requirePaperEntitlement(courseId)
 *   /api/v2/progress    GET|PATCH /:learnerId/:courseId requirePaperEntitlement(courseId); learner = req.user
 *   /api/chat           POST /                          requirePaperEntitlement(body.lessonId, forTutor)
 *                       GET  /history/:lessonCode       requirePaperEntitlement(lessonCode)
 *   /media              static                          requirePaperEntitlement(path segment 1)
 */
process.env.USER_UPLOADS_DIR = process.env.USER_UPLOADS_DIR || '/tmp/fsa-test-user-uploads';
const fs = require('fs');
const os = require('os');
const path = require('path');
// MEDIA_DIR is read at app load: a fixture tree holding one course file and one
// 2nd Class file, so a traversal that reaches the static handler returns 200.
const MEDIA = fs.mkdtempSync(path.join(os.tmpdir(), 'fsa-course-media-'));
process.env.MEDIA_DIR = MEDIA;
for (const dir of ['C4A-1-1', '2B1-1-1', 'C4A-9-1']) {
  fs.mkdirSync(path.join(MEDIA, dir), { recursive: true });
  fs.writeFileSync(path.join(MEDIA, dir, 'slide-000.mp3'), 'fixture');
}
jest.mock('axios');
const axios = require('axios');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const app = require('../src/index');

const LEARN = 'learn.fullsteamahead.ca';
const FIXTURE = 'course-mnt-%@example.com';
const cookies = {};
let courseEnrollmentId;

async function makeUser(tag, { classCode, activePaper } = {}) {
  const email = `course-mnt-${tag}@example.com`;
  const token = `test-token-${email}`;
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name, current_session_token)
     VALUES ($1,'Course','Mount',$2) RETURNING id`, [email, token]);
  if (classCode) {
    await pool.query(`INSERT INTO subscriptions (user_id, class_code, status, active_paper) VALUES ($1,$2,'active',$3)`,
      [rows[0].id, classCode, activePaper || null]);
  }
  cookies[tag] = `fsa_session=${token}`;
  return rows[0].id;
}

beforeAll(async () => {
  await pool.query(`DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  const courseUser = await makeUser('course');
  await makeUser('none');
  await makeUser('sub', { classCode: 'second', activePaper: '2B1' });
  const { rows } = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING id`, [courseUser]);
  courseEnrollmentId = rows[0].id;
});

afterEach(async () => {
  jest.clearAllMocks();
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1`, [courseEnrollmentId]);
  await pool.query(`DELETE FROM learner_sessions WHERE learner_id LIKE $1`, [FIXTURE]);
});

afterAll(async () => {
  fs.rmSync(MEDIA, { recursive: true, force: true });
  await pool.query(`DELETE FROM course_enrollments WHERE user_id IN (SELECT id FROM platform_users WHERE email LIKE $1)`, [FIXTURE]);
  await deleteFixtureUsersByEmailLike(pool, FIXTURE);
  await pool.end();
});

const get = (path, c) => request(app).get(path).set('Host', LEARN).set('Cookie', c);
const post = (path, c, body) => request(app).post(path).set('Host', LEARN).set('Cookie', c).send(body);

const subscriptionContent = c => [
  get('/api/v2/lesson/2B1-1-1', c),
  post('/api/v2/session', c, { lesson_code: '2B1-1-1' }),
  post('/api/v2/checkpoint', c, { lesson_code: '2B1-1-1' }),
  get('/api/v2/course/2B1/outline', c),
  get('/api/v2/progress/x/2B1', c),
  post('/api/chat', c, { lessonId: '2B1-1-1', message: 'hi' }),
  get('/api/chat/history/2B1-1-1', c),
  get('/media/2B1-1-1/slide-000.mp3', c),
];

describe('course students on the lesson/tutor mounts', () => {
  it('course-only student opens an unlocked course lesson', async () => {
    const res = await get('/api/v2/lesson/C4A-1-1', cookies.course);
    expect(res.status).toBe(404); // past the gate: no fixture lesson row
    expect(res.body.error).toBe('Lesson not found');
    expect((await get('/api/v2/course/C4A/outline', cookies.course)).status).not.toBe(403);
    expect((await post('/api/v2/session', cookies.course, { lesson_code: 'C4A-1-1' })).status).toBe(200);
  });

  it('course-only student is refused a locked course lesson', async () => {
    expect((await get('/api/v2/lesson/C4A-2-1', cookies.course)).status).toBe(403);
    expect((await get('/media/C4A-2-1/slide-000.mp3', cookies.course)).status).toBe(403);
  });

  it('course-only student cannot reach subscription content on any widened mount', async () => {
    const results = await Promise.all(subscriptionContent(cookies.course));
    expect(results.map(r => r.status)).toEqual(results.map(() => 403));
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('student with neither gets 403 on every widened mount', async () => {
    const results = await Promise.all([
      ...subscriptionContent(cookies.none),
      get('/api/v2/lesson/C4A-1-1', cookies.none),
      post('/api/chat', cookies.none, { lessonId: 'C4A-1-1', message: 'hi' }),
    ]);
    expect(results.map(r => r.status)).toEqual(results.map(() => 403));
  });

  it('course-only student still refused on non-widened mounts', async () => {
    expect((await get('/api/lesson/C4A-1-1', cookies.course)).status).toBe(403);
    expect((await get('/api/attempts', cookies.course)).status).toBe(403);
  });

  it('tutor is off during an open attempt', async () => {
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, item_ids, started_at)
       VALUES ($1,'chapter_quiz',1,1, ARRAY[1,2,3,4,5,6,7,8,9,10], now() - interval '1 minute')`, [courseEnrollmentId]);
    const res = await post('/api/chat', cookies.course, { lessonId: 'C4A-1-1', message: 'hi' });
    expect(res.status).toBe(423);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('tutor answers a course student with no open attempt', async () => {
    axios.post.mockResolvedValue({ data: { ok: true } });
    expect((await post('/api/chat', cookies.course, { lessonId: 'C4A-1-1', message: 'hi' })).status).toBe(200);
  });

  it('existing subscriber unaffected, and not let into the course', async () => {
    expect((await get('/api/v2/lesson/2B1-1-1', cookies.sub)).status).not.toBe(403);
    expect((await get('/api/v2/lesson/C4A-1-1', cookies.sub)).status).toBe(403);
  });

  it('course media: own unlocked file is served', async () => {
    expect((await get('/media/C4A-1-1/slide-000.mp3', cookies.course)).status).toBe(200);
  });

  it.each([
    '/media/C4A-1-1/../2B1-1-1/slide-000.mp3',
    '/media/C4A-1-1/%2e%2e/2B1-1-1/slide-000.mp3',
    '/media/C4A-1-1/%2E%2E%2F2B1-1-1/slide-000.mp3',
    '/media///2B1-1-1/slide-000.mp3',
    '/media/C4A-1-1/../C4A-9-1/slide-000.mp3',
    '/media/C4A-1-1/x/slide-000.mp3',
  ])('media path tricks never reach another folder: %s', async url => {
    const res = await get(url, cookies.course);
    expect([403, 404]).toContain(res.status);
  });

  it('chat forwards a trimmed lessonId and refuses a non-string one', async () => {
    axios.post.mockResolvedValue({ data: { ok: true } });
    expect((await post('/api/chat', cookies.course, { lessonId: ' C4A-1-1 ', message: 'hi' })).status).toBe(200);
    expect(axios.post.mock.calls[0][1].lessonId).toBe('C4A-1-1');
    expect((await post('/api/chat', cookies.course, { lessonId: ['C4A-1-1'], message: 'hi' })).status).toBe(400);
  });
});
