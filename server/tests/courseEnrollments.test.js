// Fourth Class course enrollment service + DB-backed progress loader.
const { pool } = require('./testPool');
const { deleteFixtureUsersByEmailLike } = require('./fixtureCleanup');
const { createEnrollment, getLiveEnrollment, expireDueEnrollments } = require('../src/services/course/enrollments');
const { loadProgress } = require('../src/services/course/progress');

const PATTERN = 'course-enr-%@example.com';
const users = {};

async function user(tag) {
  const { rows } = await pool.query(
    `INSERT INTO platform_users (email, first_name, last_name) VALUES ($1,'T','T') RETURNING id`,
    [`course-enr-${tag}@example.com`]);
  users[tag] = rows[0].id;
  return rows[0].id;
}

beforeAll(async () => {
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  for (const t of ['a', 'b', 'c', 'd', 'e']) await user(t);
});

afterAll(async () => {
  await pool.query('DELETE FROM course_enrollments WHERE user_id = ANY($1::int[])', [Object.values(users)]);
  await deleteFixtureUsersByEmailLike(pool, PATTERN);
  await pool.end();
});

describe('course enrollments', () => {
  it('creates an active enrollment expiring 12 months after intake (Alberta midnight)', async () => {
    const row = await createEnrollment({ userId: users.a, courseCode: 'C4A', intakeDate: '2027-01-04', createdBy: 'test' }, pool);
    expect(row.status).toBe('active');
    expect(new Date(row.access_expires_at).toISOString()).toBe('2028-01-04T06:00:00.000Z');
    const live = await getLiveEnrollment(users.a, 'C4A', pool);
    expect(live.id).toBe(row.id);
    expect(await getLiveEnrollment(users.a, 'C4B', pool)).toBeNull();
  });

  it('refuses a second live enrollment', async () => {
    await expect(createEnrollment({ userId: users.a, courseCode: 'C4A', intakeDate: '2027-02-01', createdBy: 'test' }, pool))
      .rejects.toThrow('already enrolled');
  });

  it.each(['c4a', 'C4C'])('refuses unknown course %s', async code => {
    await expect(createEnrollment({ userId: users.b, courseCode: code, intakeDate: '2027-01-04', createdBy: 'test' }, pool))
      .rejects.toThrow('unknown course');
  });

  it('loadProgress reflects stored attempts', async () => {
    const enr = await createEnrollment({ userId: users.c, courseCode: 'C4A', intakeDate: '2027-01-04', createdBy: 'test' }, pool);
    await pool.query(
      `INSERT INTO course_attempts (enrollment_id, kind, chapter_num, attempt_no, submitted_at, score_pct)
       VALUES ($1, 'chapter_quiz', 1, 1, now(), 70)`, [enr.id]);
    const p = await loadProgress(enr, pool, new Date('2027-03-01T00:00:00Z'));
    expect(p.chapters).toHaveLength(56);
    expect(p.chapters[0].state).toBe('passed');
    expect(p.chapters[1].state).toBe('open');
  });

  it('expireDueEnrollments expires only past-due active rows', async () => {
    const due = await createEnrollment({ userId: users.d, courseCode: 'C4B', intakeDate: '2025-01-01', createdBy: 'test' }, pool);
    const later = await createEnrollment({ userId: users.e, courseCode: 'C4B', intakeDate: '2027-01-01', createdBy: 'test' }, pool);
    const n = await expireDueEnrollments(new Date('2026-12-07T12:00:00Z'), pool);
    expect(n).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query('SELECT id, status FROM course_enrollments WHERE id = ANY($1::int[]) ORDER BY id', [[due.id, later.id]]);
    expect(rows).toEqual([{ id: due.id, status: 'expired' }, { id: later.id, status: 'active' }]);
  });
});
