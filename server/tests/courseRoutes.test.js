// GET /api/course/:courseCode/progress behind requireCourseEnrollment.
// Identity is stubbed from a header; the real requireAuth is mounted in index.js.
const express = require('express');
const request = require('supertest');
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const courseRouter = require('../src/routes/course');

const PATTERN = 'course-rt-%@example.com';
const users = {};

function buildApp() {
  const app = express();
  app.use((req, _res, next) => {
    const id = req.get('x-test-user');
    if (id) req.user = { id: Number(id), email: `user${id}@example.com` };
    next();
  });
  app.use('/api/course', courseRouter);
  return app;
}

beforeAll(async () => {
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  for (const t of ['enrolled', 'applied', 'expired']) {
    const { rows } = await pool.query(
      `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1,'T','T') RETURNING id`,
      [`course-rt-${t}@example.com`]);
    users[t] = rows[0].id;
  }
  await pool.query(
    `INSERT INTO course_enrollments (user_id, course_code, status, intake_date, access_expires_at)
     VALUES ($1,'C4A','active','2026-12-01', now() + interval '6 months'),
            ($2,'C4A','applied','2026-12-01', now() + interval '6 months'),
            ($3,'C4A','expired','2025-01-06', now() - interval '1 day')`,
    [users.enrolled, users.applied, users.expired]);
  const { rows: [ex] } = await pool.query(
    `SELECT id FROM course_enrollments WHERE user_id = $1`, [users.expired]);
  await pool.query(
    `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, submitted_at, score_pct)
     VALUES ($1, 'chapter_quiz', 1, 1, now() - interval '30 days', 80)`, [ex.id]);
});

afterAll(async () => {
  await pool.query('DELETE FROM course_enrollments WHERE user_id = ANY($1::int[])', [Object.values(users)]);
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

describe('/api/course/:courseCode/progress', () => {
  const app = buildApp();

  it('no user gets 403', async () => {
    const res = await request(app).get('/api/course/C4A/progress');
    expect(res.status).toBe(403);
  });

  it.each(['c4a', 'C4C'])('404 for unknown or lower-case course code %s', async code => {
    const res = await request(app).get(`/api/course/${code}/progress`).set('x-test-user', String(users.enrolled));
    expect(res.status).toBe(404);
  });

  it('403 for a course the user is not enrolled in', async () => {
    const res = await request(app).get('/api/course/C4B/progress').set('x-test-user', String(users.enrolled));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('You are not enrolled in this course.');
  });

  it('403 while only applied', async () => {
    const res = await request(app).get('/api/course/C4A/progress').set('x-test-user', String(users.applied));
    expect(res.status).toBe(403);
  });

  it('an expired student can still read their record, with nothing open', async () => {
    const res = await request(app).get('/api/course/C4A/progress').set('x-test-user', String(users.expired));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('expired');
    expect(res.body.progress.active).toBe(false);
    expect(res.body.progress.chapters[0].state).toBe('passed');
    expect(res.body.progress.chapters[1].state).toBe('locked');
  });

  it('200 with progress for an enrolled user', async () => {
    const res = await request(app).get('/api/course/C4A/progress').set('x-test-user', String(users.enrolled));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ courseCode: 'C4A', status: 'active' });
    expect(res.body.accessExpiresAt).toBeTruthy();
    expect(res.body.progress.chapters).toHaveLength(56);
    expect(res.body.progress.chapters[0].state).toBe('open');
  });
});
