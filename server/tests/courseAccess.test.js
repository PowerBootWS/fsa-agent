// Course content access (Plan 2 Task 1): which C4A/C4B lesson codes an
// enrolled student may open, and the tutor-off rule during an open attempt.
const express = require('express');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { checkCourseContent, isOpenAttempt } = require('../src/services/course/access');
const { requirePaperEntitlement } = require('../src/middleware/requirePaperEntitlement');
const { courseOfCode } = require('../src/config/fourthClassCourse');

const PATTERN = 'course-acc-%@example.com';
let userId;
let enrollmentId;
const NOW = new Date();

beforeAll(async () => {
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ('course-acc-a@example.com','T','T') RETURNING id`);
  userId = rows[0].id;
  const e = await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING id`, [userId]);
  enrollmentId = e.rows[0].id;
  await pool.query(
    `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, submitted_at, score_pct)
     VALUES ($1,'chapter_quiz',1,1, now() - interval '2 days', 80)`, [enrollmentId]);
});

afterEach(async () => {
  await pool.query(`DELETE FROM course_attempts WHERE enrollment_id = $1 AND chapter_num = 2`, [enrollmentId]);
});

afterAll(async () => {
  await pool.query('DELETE FROM course_enrollments WHERE user_id = $1', [userId]);
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

async function openChapter2Attempt(minutesAgo) {
  await pool.query(
    `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, item_ids, started_at)
     VALUES ($1,'chapter_quiz',2,1, ARRAY[1,2,3,4,5,6,7,8,9,10], now() - ($2 || ' minutes')::interval)`,
    [enrollmentId, String(minutesAgo)]);
}

describe('courseOfCode', () => {
  it.each([['C4A-1-1', 'C4A'], ['c4b-3', 'C4B'], ['C4A', 'C4A'], ['4A-1-1', null], ['2B1-1-1', null], ['C4C-1', null]])(
    '%s -> %s', (code, want) => expect(courseOfCode(code)).toBe(want));
});

describe('isOpenAttempt', () => {
  const t0 = new Date('2026-12-07T12:00:00Z');
  const row = { submitted_at: null, started_at: t0, item_ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
  it('open within limit + grace', () => expect(isOpenAttempt(row, new Date(t0.getTime() + 1019e3))).toBe(true));
  it('closed after limit + grace', () => expect(isOpenAttempt(row, new Date(t0.getTime() + 1021e3))).toBe(false));
  it('submitted is not open', () => expect(isOpenAttempt({ ...row, submitted_at: t0 }, t0)).toBe(false));
});

describe('checkCourseContent', () => {
  const check = (code, opts = {}) => checkCourseContent(userId, code, { db: pool, now: NOW, ...opts });

  it("enrolled student may open an unlocked chapter's lesson", async () => {
    expect((await check('C4A-2-1')).ok).toBe(true);
  });

  it('locked chapter is refused', async () => {
    const r = await check('C4A-3-1');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(403);
    expect(r.error).toBe('This chapter is locked. Pass the previous quiz or unit test first.');
  });

  it('course-level and chapter-level codes need only enrollment', async () => {
    expect((await check('C4A')).ok).toBe(true);
    expect((await check('C4A-1')).ok).toBe(true);
  });

  it('other course refused', async () => {
    const r = await check('C4B-1-1');
    expect(r.status).toBe(403);
    expect(r.error).toBe('You are not enrolled in this course.');
  });

  it('expired by date even while status is active', async () => {
    const r = await check('C4A-1-1', { now: new Date(Date.now() + 400 * 86400e3) });
    expect(r.status).toBe(403);
    expect(r.error).toBe('You are not enrolled in this course.');
  });

  it('tutor is off during an open attempt', async () => {
    await openChapter2Attempt(1);
    const r = await check('C4A-2-1', { forTutor: true });
    expect(r.status).toBe(423);
    expect(r.error).toBe('The tutor is off while a quiz or test is in progress.');
    expect((await check('C4A-2-1')).ok).toBe(true);
  });

  it('a closed (timed-out) attempt does not block the tutor', async () => {
    await openChapter2Attempt(30);
    expect((await check('C4A-2-1', { forTutor: true })).ok).toBe(true);
  });
});

describe('tutor off across both courses', () => {
  let otherEnrollment;
  afterEach(async () => {
    if (otherEnrollment) await pool.query('DELETE FROM course_enrollments WHERE id = $1', [otherEnrollment]);
    otherEnrollment = null;
  });

  it('an open C4B attempt turns off the tutor on C4A lessons too', async () => {
    const { rows: [e] } = await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1,'C4B','active','2026-12-01', now() + interval '6 months') RETURNING id`, [userId]);
    otherEnrollment = e.id;
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, item_ids, started_at)
       VALUES ($1,'chapter_quiz',1,1, ARRAY[1,2,3], now() - interval '1 minute')`, [e.id]);
    const r = await checkCourseContent(userId, 'C4A-1-1', { db: pool, now: NOW, forTutor: true });
    expect(r.status).toBe(423);
  });
});

describe('requirePaperEntitlement delegates course codes', () => {
  const app = express();
  app.use((req, _res, next) => { req.user = { id: userId }; next(); });
  app.get('/x/:code', requirePaperEntitlement(req => req.params.code, { db: pool }), (_req, res) => res.json({ ok: true }));

  it('locked chapter -> 403', async () => {
    expect((await request(app).get('/x/C4A-3-1')).status).toBe(403);
  });
  it('unlocked chapter -> next', async () => {
    expect((await request(app).get('/x/C4A-2-1')).status).toBe(200);
  });
});

describe('lesson-only chapter (C4A 14)', () => {
  const P2 = 'course-acc-lo-%@example.com';
  let uid;
  let eid;
  beforeAll(async () => {
    await deleteFixtureUsersByEmailLike(pool, P2);
    uid = (await pool.query(
      `INSERT INTO platform_users (email, first_name, last_name) VALUES ('course-acc-lo-a@example.com','T','T') RETURNING id`)).rows[0].id;
    eid = (await pool.query(
      `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
       VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months') RETURNING id`, [uid])).rows[0].id;
    for (let n = 1; n <= 13; n++) {
      await pool.query(`INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, submitted_at, score_pct)
        VALUES ($1,'chapter_quiz',$2,1, now() - interval '2 days', 80)`, [eid, n]);
    }
    for (const u of [1, 2]) {
      await pool.query(`INSERT INTO course_attempts (enrollment_id, kind, unit_num, attempt_no, submitted_at, score_pct)
        VALUES ($1,'unit_test',$2,1, now() - interval '2 days', 80)`, [eid, u]);
    }
  });
  afterAll(async () => {
    await pool.query('DELETE FROM course_attempts WHERE enrollment_id = $1', [eid]);
    await pool.query('DELETE FROM course_enrollments WHERE id = $1', [eid]);
    await deleteFixtureUsersByEmailLike(pool, P2);
  });

  it('opens once Unit 3 opens, and the next chapter opens without a chapter 14 quiz', async () => {
    expect((await checkCourseContent(uid, 'C4A-14-1', { db: pool, now: NOW })).ok).toBe(true);
    expect((await checkCourseContent(uid, 'C4A-15-1', { db: pool, now: NOW })).ok).toBe(true);
    expect((await checkCourseContent(uid, 'C4A-16-1', { db: pool, now: NOW })).status).toBe(403);
  });

  it('has no chapter quiz to start', async () => {
    const { startAttempt } = require('../src/services/course/attempts');
    const enr = (await pool.query('SELECT * FROM course_enrollments WHERE id = $1', [eid])).rows[0];
    await expect(startAttempt(enr, { kind: 'chapter_quiz', chapterNum: 14 }, { db: pool, now: NOW }))
      .rejects.toMatchObject({ status: 409 });
  });
});
